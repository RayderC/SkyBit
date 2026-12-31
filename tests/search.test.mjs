import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OUTSIDE, addUser, at, call, has, put } from "./helpers.mjs";

const mod = addUser("mod", "mod");
const viewer = addUser("viewer", "user");

put("Trips/2024/Lake Photo.jpg"); put("Trips/2024/notes.txt"); put("Docs/lake.txt"); put("Docs/deep/er/The lake report.pdf");
put("lake/inner.txt"); put("lakeside.txt"); put(".skybit-trash/lake secret.txt"); put(".skybit-uploads/lake part.txt");
fs.writeFileSync(path.join(OUTSIDE, "lake outside.txt"), "secret");
let linked = true;
try { fs.symlinkSync(OUTSIDE, at("lake-link"), "junction"); } catch { linked = false; }

const find = async (q, folder, who = viewer) => (await call(who, "files/search", { query: { q, ...(folder !== undefined ? { folder } : {}) } })).json;
const paths = r => r.results.map(x => x.path).sort();
async function ready() {
  for (let i = 0; i < 100; i++) { if (!(await find("lake")).scanning) return; await new Promise(r => setTimeout(r, 20)); }
  assert.fail("never finished reading the folders");
}

test("search needs an account", async () => {
  assert.equal((await call(null, "files/search", { query: { q: "lake" } })).status, 401);
});

test("names are found in every folder, whatever the case, and never the trash or outside", async () => {
  await ready();
  assert.deepEqual(paths(await find("LAKE")), ["Docs/deep/er/The lake report.pdf", "Docs/lake.txt", "Trips/2024/Lake Photo.jpg", "lake", "lakeside.txt"]);
  assert.deepEqual(paths(await find("report lake")), ["Docs/deep/er/The lake report.pdf"]);
  assert.deepEqual(paths(await find("inner")), ["lake/inner.txt"]);
  assert.deepEqual(paths(await find("outside")), []);
  assert.ok(linked, "the link test needs links");
});

test("exact names come first, with the details a row needs", async () => {
  const { results, total } = await find("lake");
  assert.deepEqual(results.slice(0, 2).map(r => r.path), ["lake", "Docs/lake.txt"]);
  assert.equal(results[0].type, "folder");
  assert.equal(results[1].size, "Docs/lake.txt".length);
  assert.equal(total, 5);
});

test("the folder on screen can be left out", async () => {
  assert.deepEqual(paths(await find("lake", "")), ["Docs/deep/er/The lake report.pdf", "Docs/lake.txt", "Trips/2024/Lake Photo.jpg"]);
  assert.ok(!paths(await find("lake", "Docs")).includes("Docs/lake.txt"));
});

test("a rename, a delete and a new folder all show up", async () => {
  await call(mod, "files/rename", { body: { from: "Docs/lake.txt", newName: "lake house.txt" } });
  const after = paths(await find("lake"));
  assert.ok(after.includes("Docs/lake house.txt") && !after.includes("Docs/lake.txt"), after.join());
  await call(mod, "files/delete", { body: { path: "Trips/2024" } });
  assert.equal(has("Trips/2024"), false);
  assert.ok(!paths(await find("photo")).length);
  put("Trips/New/sub/canyon.jpg");
  await call(viewer, "files/list", { query: { folder: "Trips" } });
  let got = [];
  for (let i = 0; i < 50 && !got.length; i++) { got = paths(await find("canyon")); await new Promise(r => setTimeout(r, 10)); }
  assert.deepEqual(got, ["Trips/New/sub/canyon.jpg"]);
});

test("short, missing and huge searches are handled", async () => {
  assert.deepEqual((await find("l")).results, []);
  assert.equal((await call(viewer, "files/search")).status, 400);
  assert.equal((await call(viewer, "files/search", { query: { q: "x".repeat(201) } })).status, 400);
  assert.equal((await call(viewer, "files/search", { body: { q: "lake" } })).status, 405);
});

test("results stop at 200 but the count doesn't", async () => {
  for (let i = 0; i < 230; i++) put(`many/bulk ${i}.txt`, "x");
  await call(viewer, "files/list", { query: { folder: "" } });
  let r;
  for (let i = 0; i < 100; i++) { r = await find("bulk"); if (r.total === 230) break; await new Promise(x => setTimeout(x, 20)); }
  assert.equal(r.total, 230);
  assert.equal(r.results.length, 200);
});
