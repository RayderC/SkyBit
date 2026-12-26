import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CONFIG, addUser, at, call, has, put, read } from "./helpers.mjs";

const db = await import("../lib/db.ts");
const admin = addUser("admin", "admin");
const mod = addUser("mod", "mod");
const viewer = addUser("viewer", "user");

test("signed-out people and plain users can't change anything", async () => {
  put("guard/a.txt", "a");
  const tries = {
    "files/delete": { path: "guard/a.txt" }, "files/bulk-delete": { paths: ["guard/a.txt"] },
    "files/move": { src: "guard/a.txt", dest: "guard2" }, "files/bulk-move": { paths: ["guard/a.txt"], dest: "guard2" },
    "files/rename": { from: "guard/a.txt", newName: "b.txt" }, "files/save": { path: "guard/a.txt", content: "changed" },
    "files/copy": { src: "guard/a.txt", dest: "guard2" }, "files/bulk-copy": { paths: ["guard/a.txt"], dest: "guard2" },
    "files/new-file": { folder: "guard", name: "n.txt" }, "files/new-folder": { folder: "guard", name: "n" },
    "files/move-job": { paths: ["guard/a.txt"], dest: "guard2" }, "files/copy-job": { paths: ["guard/a.txt"], dest: "guard2" },
    "trash/index": { action: "empty" },
  };
  for (const [route, body] of Object.entries(tries)) for (const who of [null, viewer]) {
    const { status } = await call(who, route, { body });
    assert.ok(status === 401 || status === 403, `${route} as ${who?.username ?? "nobody"} gave ${status}`);
  }
  assert.deepEqual(fs.readdirSync(at("guard")), ["a.txt"]);
  assert.equal(read("guard/a.txt"), "a");
  assert.equal(has("guard2"), false);
});

test("a request from another website is refused", async () => {
  put("csrf.txt");
  const r = await call(admin, "files/delete", { body: { path: "csrf.txt" }, headers: { origin: "https://evil.example" } });
  assert.equal(r.status, 403);
  assert.ok(has("csrf.txt"));
});

test("a changed password ends the old session", async () => {
  const temp = addUser("temp", "mod");
  assert.equal((await call(temp, "files/new-folder", { body: { folder: "", name: "before" } })).status, 200);
  db.updateUser(temp.id, { password: "new-hash" });
  assert.equal((await call(temp, "files/new-folder", { body: { folder: "", name: "after" } })).status, 403);
  assert.equal(has("after"), false);
});

test("delete then restore, through the routes", async () => {
  put("r/one.txt", "1");
  put("r/two.txt", "2");
  assert.equal((await call(mod, "files/bulk-delete", { body: { paths: ["r/one.txt", "r/two.txt", "r/missing.txt"] } })).json.ok, true);
  assert.deepEqual(fs.readdirSync(at("r")), []);
  const { items } = (await call(mod, "trash/index")).json;
  assert.deepEqual(items.map(i => i.name).sort(), ["one.txt", "two.txt"]);
  for (const i of items) {
    const r = await call(mod, "trash/index", { body: { action: "restore", id: i.id } });
    assert.deepEqual([r.status, r.json.path], [200, i.from]);
  }
  assert.equal(read("r/one.txt") + read("r/two.txt"), "12");
});

test("the files folder and the trash can't be deleted, moved or renamed", async () => {
  put("root.txt");
  for (const p of ["", "/", "..", ".skybit-trash"]) {
    assert.equal((await call(admin, "files/delete", { body: { path: p } })).status, 400, p);
    assert.equal((await call(admin, "files/move", { body: { src: p, dest: "elsewhere" } })).status, 400, p);
    assert.equal((await call(admin, "files/bulk-delete", { body: { paths: [p] } })).json.ok, false, p);
  }
  assert.ok(has("root.txt"));
});

test("moving and copying never overwrite", async () => {
  put("m/a.txt", "from m");
  put("target/a.txt", "already here");
  assert.equal((await call(mod, "files/move", { body: { src: "m/a.txt", dest: "target" } })).status, 200);
  assert.equal(read("target/a.txt"), "already here");
  assert.equal(read("target/a (1).txt"), "from m");
  assert.equal(has("m/a.txt"), false);
  await call(mod, "files/copy", { body: { src: "target/a.txt", dest: "m" } });
  assert.equal(read("m/a.txt") + read("target/a.txt"), "already herealready here");
});

test("a folder can't be moved into itself", async () => {
  put("self/inner/a.txt", "a");
  assert.equal((await call(mod, "files/move", { body: { src: "self", dest: "self/inner" } })).status, 400);
  assert.equal(read("self/inner/a.txt"), "a");
});

test("renaming and creating refuse a name that's taken or unsafe", async () => {
  put("n/a.txt", "a");
  put("n/b.txt", "b");
  assert.equal((await call(mod, "files/rename", { body: { from: "n/a.txt", newName: "b.txt" } })).status, 409);
  assert.equal((await call(mod, "files/rename", { body: { from: "n/a.txt", newName: "../up.txt" } })).status, 400);
  assert.equal((await call(mod, "files/new-folder", { body: { folder: "n", name: "../up" } })).status, 400);
  assert.equal((await call(mod, "files/new-file", { body: { folder: "n", name: "a.txt" } })).json.name, "a (1).txt");
  assert.equal(read("n/a.txt") + read("n/b.txt"), "ab");
  assert.equal((await call(mod, "files/rename", { body: { from: "n/a.txt", newName: "c.txt" } })).status, 200);
  assert.equal(read("n/c.txt"), "a");
});

test("downloads need signing in, and send exactly the bytes asked for", async () => {
  put("song.mp3", "0123456789");
  const q = { path: "song.mp3" };
  assert.equal((await call(null, "files/download", { query: q })).status, 401);
  assert.equal((await call(viewer, "files/download", { query: q })).bytes.toString(), "0123456789");
  const part = async range => { const r = await call(viewer, "files/download", { query: q, headers: { range } }); return [r.status, r.bytes.toString(), r.headers.get("content-range")]; };
  assert.deepEqual(await part("bytes=2-4"), [206, "234", "bytes 2-4/10"]);
  assert.deepEqual(await part("bytes=7-"), [206, "789", "bytes 7-9/10"]);
  assert.deepEqual(await part("bytes=-3"), [206, "789", "bytes 7-9/10"]);
  assert.equal((await part("bytes=20-"))[0], 416);
  assert.equal((await call(viewer, "files/download", { query: { path: "../config/data.json" } })).status, 400);
});

test("downloading everything as a zip leaves the trash out", async () => {
  put("binned-name.txt", "x");
  put("kept-name.txt", "x");
  await call(mod, "files/delete", { body: { path: "binned-name.txt" } });
  const zip = (await call(viewer, "files/download", { query: { path: "" } })).bytes.toString("latin1");
  assert.ok(zip.includes("kept-name.txt"));
  assert.equal(zip.includes("binned-name.txt"), false);
});

test("a damaged data file stops the app instead of starting over with no accounts", () => {
  const file = path.join(CONFIG, "data.json");
  const good = fs.readFileSync(file, "utf8");
  try {
    fs.writeFileSync(file, good.slice(0, 40));
    assert.throws(() => db.countUsers(), /could not be read/);
    assert.throws(() => db.setConfig("a", "b"), /could not be read/);
    assert.equal(fs.readFileSync(file, "utf8"), good.slice(0, 40));
  } finally { fs.writeFileSync(file, good); }
  assert.ok(db.countUsers() >= 3);
});
