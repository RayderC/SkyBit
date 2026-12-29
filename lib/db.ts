/**
 * Pure JSON file-based data store — no native compilation required.
 * Stores users, temp shares, and site config in config/data.json
 */
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

export interface User {
  id: number;
  username: string;
  password: string;
  role: 'admin' | 'mod' | 'user';
  tokenVersion?: number;
  created_at: string;
  /** The Amethyst user this account belongs to ("<Amethyst id>:<user id>"), once they've signed in through it. */
  amethyst?: string;
  /** When the role last changed (ms), so Amethyst's role only wins when it was set later. */
  roleAt?: number;
}

export interface TempShare {
  token: string;
  filepath: string;
  expires_at: string;
  created_at: string;
  /** bcrypt hash. When set, the link asks for a password before it shows or sends anything. */
  passwordHash?: string;
}

/** Something deleted, waiting in the trash for 30 days. The item itself is in .skybit-trash/<id>/. */
export interface TrashItem {
  id: string;
  name: string;
  /** Where it was, relative to the files folder. */
  from: string;
  isDir: boolean;
  size: number | null;
  deletedAt: string;
  deletedBy: string;
}

export interface SignInRecord {
  userId: number;
  at: string;
  ip: string | null;
  device: string;
  ok: boolean;
}

export interface DbData {
  users: User[];
  tempShares: TempShare[];
  config: Record<string, string>;
  nextUserId: number;
  trash?: TrashItem[];
  signIns?: SignInRecord[];
}

// ── Storage path ────────────────────────────────────────────────────────────

const dbDir = process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), 'config');

const dbFile = path.join(dbDir, 'data.json');

/** The file that holds accounts, shares, the trash list and settings. Backups copy it. */
export const DATA_FILE = dbFile;

if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

// ── Read / Write ─────────────────────────────────────────────────────────────

function fresh(): DbData {
  return { users: [], tempShares: [], config: {}, nextUserId: 1 };
}

function read(): DbData {
  try {
    if (!fs.existsSync(dbFile)) return fresh();
    return JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  } catch (e) {
    // Never start fresh here: with no users the app would offer first-time setup, and whoever
    // reached it first would become admin of every file on the server.
    console.error(`[SkyBit] Can't read ${dbFile}. Restore it from a backup to continue.`, e);
    throw new Error('The user database could not be read');
  }
}

function write(data: DbData): void {
  // Write then rename, so a crash mid-write can't leave a truncated file behind.
  const tmp = `${dbFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, dbFile);
}

// ── Initialise ───────────────────────────────────────────────────────────────

function init() {
  const data = read();
  let changed = false;

  // Seed site config
  if (!data.config['site_name']) {
    data.config['site_name'] = process.env.SITE_NAME || 'SkyBit';
    changed = true;
  }

  // Migrate legacy users.json
  const legacyPath = path.join(dbDir, 'users.json');
  if (fs.existsSync(legacyPath)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as Record<
        string, { password: string; role: string }
      >;
      for (const [username, info] of Object.entries(legacy)) {
        if (!data.users.find(u => u.username.toLowerCase() === username.toLowerCase())) {
          data.users.push({
            id: data.nextUserId++,
            username,
            password: info.password,
            role: (info.role as User['role']) || 'user',
            created_at: new Date().toISOString(),
          });
        }
      }
      fs.renameSync(legacyPath, legacyPath + '.migrated');
      changed = true;
      console.log('[SkyBit] Migrated users.json → data.json');
    } catch { /* silent */ }
  }

  if (changed) write(data);
}

init();

// ── Users API ─────────────────────────────────────────────────────────────────

export function getUserByUsername(username: string): User | undefined {
  return read().users.find(u => u.username.toLowerCase() === username.toLowerCase());
}

export function getUserById(id: number): User | undefined {
  return read().users.find(u => u.id === id);
}

/** Everyone, without password hashes. `amethyst`: linked to an Amethyst account. `noPassword`: made by Amethyst, no password set yet. */
export function listUsers(): (Omit<User, 'password' | 'amethyst'> & { amethyst: boolean; noPassword: boolean })[] {
  return read().users.map(({ password, amethyst, ...u }) => ({ ...u, amethyst: !!amethyst, noPassword: password.startsWith('!sso-') }));
}

export function countUsers(): number {
  return read().users.length;
}

export function createUser(username: string, password: string, role: User['role']): void {
  const data = read();
  if (data.users.find(u => u.username.toLowerCase() === username.toLowerCase())) {
    throw new Error('Username already exists');
  }
  data.users.push({ id: data.nextUserId++, username: username.trim(), password, role, created_at: new Date().toISOString() });
  write(data);
}

export function updateUser(
  id: number,
  updates: { username?: string; password?: string; role?: User['role'] }
): void {
  const data = read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('User not found');
  if (updates.username) {
    if (data.users.find(u => u.username.toLowerCase() === updates.username!.toLowerCase() && u.id !== id)) {
      throw new Error('Username already taken');
    }
    data.users[idx].username = updates.username.trim();
  }
  if (updates.password) {
    data.users[idx].password = updates.password;
    data.users[idx].tokenVersion = (data.users[idx].tokenVersion ?? 0) + 1;
  }
  if (updates.role && updates.role !== data.users[idx].role) {
    data.users[idx].role = updates.role;
    data.users[idx].roleAt = Date.now();
  }
  write(data);
}

/** Reads everything. For the trash, sign-ins and backups. */
export function readData(): DbData {
  return read();
}

/** Reads, lets `fn` change it, and writes it back. Returns what `fn` returns. */
export function updateData<T>(fn: (d: DbData) => T): T {
  const data = read();
  const out = fn(data);
  write(data);
  return out;
}

/** Puts everything back as `data`, to undo a change that failed part way. */
export function writeBack(data: DbData): void { write(data); }

/** Ends every session this person has. Returns the new version. */
export function bumpTokenVersion(id: number): number {
  return updateData(d => {
    const u = d.users.find(x => x.id === id);
    if (!u) throw new Error('User not found');
    u.tokenVersion = (u.tokenVersion ?? 0) + 1;
    return u.tokenVersion;
  });
}

export function otherAdminExists(id: number): boolean {
  return read().users.some(u => u.role === 'admin' && u.id !== id);
}

export function deleteUser(id: number): void {
  const data = read();
  data.users = data.users.filter(u => u.id !== id);
  write(data);
}

// ── Temp Shares API ───────────────────────────────────────────────────────────

export function createShare(token: string, filepath: string, expiresAt: string, passwordHash?: string): void {
  const data = read();
  data.tempShares.push({ token, filepath, expires_at: expiresAt, created_at: new Date().toISOString(), ...(passwordHash ? { passwordHash } : {}) });
  write(data);
}

export function getShare(token: string): TempShare | undefined {
  return read().tempShares.find(s => s.token === token);
}

export function listShares(): TempShare[] {
  const now = new Date().toISOString();
  return read().tempShares.filter(s => s.expires_at > now);
}

export function updateShare(token: string, expiresAt: string): void {
  const data = read();
  const s = data.tempShares.find(s => s.token === token);
  if (s) { s.expires_at = expiresAt; write(data); }
}

export function deleteShare(token: string): void {
  const data = read();
  data.tempShares = data.tempShares.filter(s => s.token !== token);
  write(data);
}

export function cleanupExpiredShares(): void {
  const data = read();
  const now = new Date().toISOString();
  data.tempShares = data.tempShares.filter(s => s.expires_at > now);
  write(data);
}

// ── Config API ────────────────────────────────────────────────────────────────

export function getConfig(key: string): string | undefined {
  return read().config[key];
}

export function setConfig(key: string, value: string): void {
  const data = read();
  data.config[key] = value;
  write(data);
}
