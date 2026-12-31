import fs from 'fs';
import path from 'path';
import { BASE_DIR, HIDDEN_ROOT_NAMES, formatSize, getFileType, resolveSafePath } from './fs';

/**
 * Finds files and folders by name in every folder. Reading a few terabytes of folders takes minutes, so the names are
 * kept in memory: read once in the background, updated whenever someone opens a folder, and read again now and then.
 * Only names are kept, never contents, and nothing is written to disk.
 */

/** Folder path ("" is the top) to the names in it. Folders end in "/", which no name can contain. */
type Index = Map<string, string[]>;

interface State {
  index: Index;
  /** The list a refresh is putting together. Searches use the old one until it's done. */
  building: Index | null;
  complete: boolean;
  finishedAt: number;
  tookMs: number;
}

// Next bundles each route separately, so a plain module variable would give each its own copy.
const g = globalThis as unknown as { __skybitSearch?: State };
const state = (g.__skybitSearch ??= { index: new Map(), building: null, complete: false, finishedAt: 0, tookMs: 0 });

export const MAX_RESULTS = 200;
export const MIN_QUERY = 2;
/** Two at a time: Node has four file workers, and browsing and downloads need the others. */
const WORKERS = 2;
const FRESH_MS = 10 * 60_000;

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Names in a folder, or null when it can't be read. Symlinks count as files, so nothing outside is ever walked into. */
async function readNames(rel: string): Promise<string[] | null> {
  try {
    const entries = await fs.promises.readdir(path.join(BASE_DIR, rel), { withFileTypes: true });
    return entries.filter(e => rel || !HIDDEN_ROOT_NAMES.has(e.name)).map(e => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {
    return null;
  }
}

/** Reads a folder and everything under it into each of the lists. */
async function walk(from: string[], into: Index[]) {
  const queue = [...from];
  let busy = 0;
  await new Promise<void>(resolve => {
    const next = () => {
      if (!queue.length && !busy) return resolve();
      while (busy < WORKERS && queue.length) {
        const rel = queue.pop()!;
        busy++;
        readNames(rel).then(names => {
          if (names) {
            for (const ix of into) ix.set(rel, names);
            for (const n of names) if (n.endsWith('/')) queue.push(join(rel, n.slice(0, -1)));
          }
          busy--;
          next();
        });
      }
    };
    next();
  });
}

/** Starts reading every folder in the background, unless that's already happening or was done recently. */
export function keepFresh() {
  // A big collection takes longer to read, so it's read less often.
  if (state.building || (state.complete && Date.now() - state.finishedAt < Math.max(FRESH_MS, state.tookMs * 10))) return;
  const started = Date.now();
  // The first time there's nothing older to search, so results come from the list as it fills.
  const building: Index = state.complete ? new Map() : state.index;
  state.building = building;
  walk([''], [building]).then(() => {
    state.index = building;
    state.building = null;
    state.complete = true;
    state.finishedAt = Date.now();
    state.tookMs = state.finishedAt - started;
  });
}

function forget(ix: Index, rel: string) {
  for (const n of ix.get(rel) ?? []) if (n.endsWith('/')) forget(ix, join(rel, n.slice(0, -1)));
  ix.delete(rel);
}

/** Brings one folder up to date, reading any folders in it that are new. */
export async function refreshFolder(rel: string): Promise<void> {
  const lists = [...new Set([state.index, state.building ?? state.index])];
  const names = await readNames(rel);
  if (!names) {
    lists.forEach(ix => forget(ix, rel));
    if (rel) await refreshFolder(parentOf(rel));
    return;
  }
  const now = new Set(names);
  const added = new Set<string>();
  for (const ix of lists) {
    const before = ix.get(rel);
    // Not reached yet: the background read will get to it.
    if (!before && !state.complete) continue;
    for (const n of before ?? []) if (n.endsWith('/') && !now.has(n)) forget(ix, join(rel, n.slice(0, -1)));
    ix.set(rel, names);
    for (const n of names) if (n.endsWith('/') && ix === state.index && !ix.has(join(rel, n.slice(0, -1)))) added.add(join(rel, n.slice(0, -1)));
  }
  if (state.complete && added.size) await walk([...added], lists);
}

export interface Hit { path: string; name: string; isDir: boolean }

/** Every word must be in the name. Exact names come first, then names that start with the search, then the rest. */
async function match(query: string, skipFolder: string | null): Promise<{ hits: Hit[]; total: number }> {
  const q = query.normalize('NFC').toLowerCase().trim();
  const words = q.split(/\s+/);
  const ranks: Hit[][] = [[], [], []];
  let total = 0, seen = 0;
  for (const [dir, names] of state.index) {
    // Let other requests in while going through a long list.
    if ((seen += names.length) > 20_000) { seen = 0; await new Promise(r => setImmediate(r)); }
    if (dir === skipFolder) continue;
    for (const entry of names) {
      const low = entry.normalize('NFC').toLowerCase();
      if (!words.every(w => low.includes(w))) continue;
      const isDir = entry.endsWith('/');
      const bare = isDir ? low.slice(0, -1) : low;
      if (isDir && !words.every(w => bare.includes(w))) continue;
      total++;
      const rank = bare === q || (!isDir && bare.slice(0, bare.lastIndexOf('.')) === q) ? 0 : bare.startsWith(q) ? 1 : 2;
      const name = isDir ? entry.slice(0, -1) : entry;
      if (ranks[rank].length < MAX_RESULTS) ranks[rank].push({ path: join(dir, name), name, isDir });
    }
  }
  const order = (a: Hit, b: Hit) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1)
    : a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.path.localeCompare(b.path));
  return { hits: ranks.flatMap(r => r.sort(order)).slice(0, MAX_RESULTS), total };
}

/** The details a file row needs, or null if it's gone or leads outside the files folder. */
async function describe(hit: Hit) {
  try {
    const full = resolveSafePath(hit.path);
    const stat = await fs.promises.stat(full);
    const isDir = hit.isDir;
    return {
      ...hit,
      type: isDir ? 'folder' : getFileType(hit.name),
      size: isDir ? null : stat.size,
      sizeFormatted: isDir ? null : formatSize(stat.size),
      modified: stat.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

/** `skipFolder` leaves out one folder's own files, which the page already has on screen. */
export async function search(query: string, skipFolder: string | null = null) {
  keepFresh();
  let { hits, total } = await match(query, skipFolder);
  let found = await Promise.all(hits.map(describe));
  // Something was renamed, moved or deleted since the names were read. Look at those folders again and retry once.
  const stale = [...new Set(hits.filter((_, i) => !found[i]).map(h => parentOf(h.path)))];
  if (stale.length) {
    for (const dir of stale) await refreshFolder(dir);
    ({ hits, total } = await match(query, skipFolder));
    found = await Promise.all(hits.map(describe));
  }
  const results = found.filter(f => f !== null);
  return { results, total: total - (found.length - results.length), scanning: !state.complete };
}
