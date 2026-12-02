// Uploads in pieces. Cloudflare (and other proxies) refuse any single request over 100 MB, so the
// browser sends a big file as a run of smaller pieces. Each piece is appended to a staging file in a
// hidden folder; when the last one lands the file moves into place. If a piece fails, the browser
// asks again from where the server says it got to, so a dropped connection costs one piece, not the file.
import fs from 'fs';
import path from 'path';
import { UPLOADS_DIR, copyRecursive } from './fs';

/** What the browser told us about the file when the first piece came in. Later pieces must agree. */
export interface UploadMeta {
  userId: number;
  name: string;
  folder: string;
  total: number;
  startedAt: string;
  /** Set once the file is in place, so a retry of the last piece hears "done" instead of "not found". */
  doneName?: string;
}

/** Unfinished uploads untouched for this long are thrown away by the hourly job. */
export const STALE_MS = 24 * 60 * 60 * 1000;

export const isUploadId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(id);

export const partPath = (id: string) => path.join(UPLOADS_DIR, `${id}.part`);
const metaPath = (id: string) => path.join(UPLOADS_DIR, `${id}.json`);

export function readMeta(id: string): UploadMeta | null {
  try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')) as UploadMeta; } catch { return null; }
}

export function startUpload(id: string, meta: UploadMeta) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(metaPath(id), JSON.stringify(meta));
  fs.writeFileSync(partPath(id), '');
}

/** How many bytes of this upload the server has. */
export function receivedBytes(id: string): number {
  try { return fs.statSync(partPath(id)).size; } catch { return 0; }
}

/** Moves the finished file to where it belongs. The note about it stays a day, then the hourly job drops it. */
export async function finishUpload(id: string, meta: UploadMeta, dest: string) {
  try {
    await fs.promises.rename(partPath(id), dest);
  } catch (e) {
    // The files folder may have other disks mounted inside it; a rename can't cross those.
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    await copyRecursive(partPath(id), dest);
    await fs.promises.unlink(partPath(id));
  }
  fs.writeFileSync(metaPath(id), JSON.stringify({ ...meta, doneName: path.basename(dest) }));
}

export function cancelUpload(id: string) {
  fs.rmSync(partPath(id), { force: true });
  fs.rmSync(metaPath(id), { force: true });
}

/** From the hourly job: drops uploads nobody has added to for a day. */
export function purgeStaleUploads(now = Date.now()) {
  if (!fs.existsSync(UPLOADS_DIR)) return;
  for (const n of fs.readdirSync(UPLOADS_DIR)) {
    const p = path.join(UPLOADS_DIR, n);
    try {
      if (now - fs.statSync(p).mtimeMs > STALE_MS) fs.rmSync(p, { force: true, recursive: true });
    } catch { /* already gone */ }
  }
}
