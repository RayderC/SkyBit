import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { addUser, at, call, has, put, read } from "./helpers.mjs";

const chunk = await import("../lib/chunkUpload.ts");
const mod = addUser("mod", "mod");
const other = addUser("othermod", "mod");
const viewer = addUser("viewer", "user");

const form = (...files) => { const f = new FormData(); for (const [name, text] of files) f.append("file", new Blob([text]), name); return f; };
const upload = (who, folder, ...files) => call(who, "files/upload", { query: { folder }, body: form(...files) });
const piece = (who, id, offset, total, text, name = "big.txt", folder = "chunks") =>
  call(who, "files/upload-chunk", { method: "POST", query: { id, offset, total, name, folder }, body: Buffer.from(text) });

test("an upload lands whole, and never replaces a file already there", async () => {
  assert.deepEqual((await upload(mod, "up", ["a.txt", "first"])).json, { uploaded: ["a.txt"], errors: [] });
  assert.deepEqual((await upload(mod, "up", ["a.txt", "second"])).json.uploaded, ["a (1).txt"]);
  assert.equal(read("up/a.txt") + "," + read("up/a (1).txt"), "first,second");
});

test("only admins and mods can upload, and only inside the files folder", async () => {
  assert.equal((await upload(viewer, "up", ["v.txt", "x"])).status, 403);
  assert.equal((await upload(null, "up", ["v.txt", "x"])).status, 403);
  assert.equal((await upload(mod, "../outside", ["v.txt", "x"])).status, 400);
  assert.equal((await upload(mod, ".skybit-trash", ["v.txt", "x"])).status, 400);
  assert.equal(has("up/v.txt"), false);
});

test("two files with the same name in one upload are both kept", async () => {
  const r = await upload(mod, "pair", ["x.txt", "one"], ["x.txt", "two"]);
  assert.deepEqual(r.json.errors, []);
  assert.deepEqual(fs.readdirSync(at("pair")).sort(), ["x (1).txt", "x.txt"]);
  assert.deepEqual([read("pair/x.txt"), read("pair/x (1).txt")].sort(), ["one", "two"]);
});

test("uploading movie.mkv leaves your own movie.mkv.part alone", async () => {
  put("dl/movie.mkv.part", "my unfinished download");
  const r = await upload(mod, "dl", ["movie.mkv", "film"]);
  assert.deepEqual(r.json.errors, []);
  assert.equal(read("dl/movie.mkv.part"), "my unfinished download");
  assert.equal(read("dl/movie.mkv"), "film");
});

test("a file sent in pieces is put back together exactly", async () => {
  const id = randomUUID();
  assert.deepEqual((await piece(mod, id, 0, 10, "hello")).json, { received: 5 });
  assert.equal(has("chunks/big.txt"), false);
  assert.deepEqual((await piece(mod, id, 5, 10, "world")).json, { done: true, name: "big.txt", received: 10 });
  assert.equal(read("chunks/big.txt"), "helloworld");
  // The answer to the last piece got lost, so the browser sends it again.
  assert.equal((await piece(mod, id, 5, 10, "world")).json.done, true);
  assert.deepEqual(fs.readdirSync(at("chunks")), ["big.txt"]);
});

test("a repeated or skipped piece is refused with where to carry on from", async () => {
  const id = randomUUID();
  await piece(mod, id, 0, 9, "abc");
  for (const offset of [0, 6]) {
    const r = await piece(mod, id, offset, 9, "abc");
    assert.deepEqual([r.status, r.json.received], [409, 3]);
  }
  await piece(mod, id, 3, 9, "defghi", "big.txt");
  assert.equal(read("chunks/big (1).txt"), "abcdefghi");
});

test("a piece bigger than the file promised is thrown away", async () => {
  const id = randomUUID();
  await piece(mod, id, 0, 6, "abc", "tight.txt");
  assert.equal((await piece(mod, id, 3, 6, "defTOOMUCH", "tight.txt")).status, 400);
  assert.equal(chunk.receivedBytes(id), 3);
  await piece(mod, id, 3, 6, "def", "tight.txt");
  assert.equal(read("chunks/tight.txt"), "abcdef");
});

test("nobody can add to, change or cancel someone else's upload", async () => {
  const id = randomUUID();
  await piece(mod, id, 0, 6, "abc", "mine.txt");
  assert.equal((await piece(other, id, 3, 6, "xyz", "mine.txt")).status, 404);
  assert.equal((await call(other, "files/upload-chunk", { method: "DELETE", query: { id } })).status, 404);
  assert.equal((await piece(mod, id, 3, 6, "def", "renamed.txt")).status, 400);
  assert.equal(chunk.receivedBytes(id), 3);
  assert.equal((await call(mod, "files/upload-chunk", { method: "DELETE", query: { id } })).status, 200);
  assert.equal(chunk.readMeta(id), null);
});

test("bad pieces are refused", async () => {
  assert.equal((await piece(viewer, randomUUID(), 0, 3, "abc")).status, 403);
  assert.equal((await piece(mod, "../../etc/passwd", 0, 3, "abc")).status, 400);
  assert.equal((await piece(mod, randomUUID(), 0, 3, "abc", "a.txt", "../out")).status, 400);
  assert.equal((await piece(mod, randomUUID(), 5, 3, "abc")).status, 400);
  assert.equal((await piece(mod, randomUUID(), 3, 6, "abc")).status, 404);
});

test("many same-named uploads finishing together all survive", async () => {
  const texts = Array.from({ length: 12 }, (_, i) => `file-${String(i).padStart(2, "0")}`);
  const done = await Promise.all(texts.map(t => piece(mod, randomUUID(), 0, t.length, t, "IMG_0001.jpg", "phones")));
  const names = fs.readdirSync(at("phones"));
  assert.equal(new Set(done.map(d => d.json.name)).size, 12);
  assert.deepEqual(names.map(n => read(`phones/${n}`)).sort(), texts);
});

test("two pieced uploads finishing at the same moment don't replace each other", async () => {
  fs.mkdirSync(at("tie"));
  const finish = text => {
    const id = randomUUID();
    const meta = { userId: mod.id, name: "t.txt", folder: "tie", total: 3, startedAt: new Date().toISOString() };
    chunk.startUpload(id, meta);
    fs.writeFileSync(chunk.partPath(id), text);
    return chunk.finishUpload(id, meta, at("tie", "t.txt"));
  };
  assert.deepEqual((await Promise.all([finish("one"), finish("two")])).sort(), ["t (1).txt", "t.txt"]);
  assert.equal(read("tie/t.txt") + read("tie/t (1).txt"), "onetwo");
});

test("unfinished uploads are cleared after a day, not before", async () => {
  const id = randomUUID();
  await piece(mod, id, 0, 9, "abc", "slow.txt");
  chunk.purgeStaleUploads();
  assert.equal(chunk.receivedBytes(id), 3);
  chunk.purgeStaleUploads(Date.now() + chunk.STALE_MS + 60_000);
  assert.equal(chunk.readMeta(id), null);
  assert.equal(fs.existsSync(chunk.partPath(id)), false);
});
