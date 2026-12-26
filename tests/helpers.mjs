// A throwaway files folder and data file, and a small server that runs the real pages/api handlers.
// Import this before anything from lib/: those files read their folders from the environment as they load.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { sealData } from "iron-session";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skybit-test-")));
export const FILES = path.join(root, "files");
export const OUTSIDE = path.join(root, "outside");
export const CONFIG = path.join(root, "config");
for (const d of [FILES, OUTSIDE, CONFIG]) fs.mkdirSync(d);
process.env.BASE_DIRECTORY = FILES;
process.env.DATABASE_PATH = path.join(CONFIG, "skybit.db");
process.env.SECRET_KEY = "a-secret-only-these-tests-ever-use-1234";

export const at = (...p) => path.join(FILES, ...p);
export const put = (rel, text = rel) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); return at(rel); };
export const read = rel => fs.readFileSync(at(rel), "utf8");
export const has = rel => fs.existsSync(at(rel));

const db = await import("../lib/db.ts");
export function addUser(name, role) {
  db.createUser(name, "not-a-real-hash", role);
  const u = db.getUserByUsername(name);
  return { id: u.id, username: name, role };
}

const cookieFor = async who => who
  ? `skybit-session=${await sealData({ userId: who.id, username: who.username, role: who.role, tokenVersion: 0 }, { password: process.env.SECRET_KEY })}`
  : "";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const mod = await import(`../pages${url.pathname}.ts`);
  req.query = Object.fromEntries(url.searchParams);
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); return res; };
  if (mod.config?.api?.bodyParser !== false) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    req.body = text ? JSON.parse(text) : undefined;
  }
  try { await mod.default(req, res); }
  catch (e) { if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ error: `crashed: ${e.stack}` })); } }
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Calls a route as `who` (null means signed out). A plain object body is sent as JSON. */
export async function call(who, route, { body, method, headers = {}, query } = {}) {
  const raw = body instanceof Uint8Array || body instanceof FormData;
  const res = await fetch(`${base}/api/${route}${query ? `?${new URLSearchParams(query)}` : ""}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { cookie: await cookieFor(who), ...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(bytes.toString("utf8")); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, bytes, json };
}
