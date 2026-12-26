import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CONFIG, at, put, read, has } from "./helpers.mjs";

const trash = await import("../lib/trash.ts");
const { TRASH_DIR } = await import("../lib/fs.ts");
const DAY = 86400_000;

/** Acts as if `from` and `to` were on different disks, where a rename is refused. */
function twoDisks(t) {
  const real = fs.renameSync;
  const inTrash = p => String(p).startsWith(TRASH_DIR);
  const m = mock.method(fs, "renameSync", (a, b) => {
    if (inTrash(a) !== inTrash(b)) throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
    return real(a, b);
  });
  t.after(() => m.mock.restore());
}

test("a deleted file goes to the trash and comes back unchanged", async () => {
  put("docs/a.txt", "hello");
  const item = await trash.moveToTrash(at("docs", "a.txt"), "rayder");
  assert.equal(has("docs/a.txt"), false);
  assert.deepEqual([item.name, item.from, item.isDir, item.size, item.deletedBy], ["a.txt", "docs/a.txt", false, 5, "rayder"]);
  assert.ok(trash.listTrash().some(t => t.id === item.id));
  assert.equal(await trash.restoreFromTrash(item.id), "docs/a.txt");
  assert.equal(read("docs/a.txt"), "hello");
  assert.equal(trash.listTrash().some(t => t.id === item.id), false);
});

test("a folder comes back with everything in it, even when its parent is gone", async () => {
  put("p/q/one.txt", "1");
  put("p/q/r/two.txt", "2");
  const item = await trash.moveToTrash(at("p", "q"), "x");
  fs.rmSync(at("p"), { recursive: true });
  await trash.restoreFromTrash(item.id);
  assert.equal(read("p/q/one.txt") + read("p/q/r/two.txt"), "12");
});

test("restoring never overwrites a newer file with the same name", async () => {
  put("same.txt", "old");
  const item = await trash.moveToTrash(at("same.txt"), "x");
  put("same.txt", "new");
  assert.equal(await trash.restoreFromTrash(item.id), "same (1).txt");
  assert.equal(read("same.txt"), "new");
  assert.equal(read("same (1).txt"), "old");
});

test("two deleted files with the same name are kept apart", async () => {
  put("twin.txt", "first");
  const a = await trash.moveToTrash(at("twin.txt"), "x");
  put("twin.txt", "second");
  const b = await trash.moveToTrash(at("twin.txt"), "x");
  await trash.restoreFromTrash(a.id);
  assert.equal(read("twin.txt"), "first");
  await trash.restoreFromTrash(b.id);
  assert.equal(read("twin (1).txt"), "second");
});

test("cleanup removes things after 30 days, not before", async () => {
  put("keep.txt");
  const item = await trash.moveToTrash(at("keep.txt"), "x");
  trash.purgeOldTrash(Date.now() + 29 * DAY);
  assert.ok(trash.listTrash().some(t => t.id === item.id));
  assert.ok(fs.existsSync(path.join(TRASH_DIR, item.id, "keep.txt")));
  trash.purgeOldTrash(Date.now() + 31 * DAY);
  assert.equal(trash.listTrash().some(t => t.id === item.id), false);
  assert.equal(fs.existsSync(path.join(TRASH_DIR, item.id)), false);
});

test("deleting forever takes one item, and an odd id can't reach other folders", async () => {
  put("safe/x.txt");
  put("d1.txt");
  put("d2.txt");
  const a = await trash.moveToTrash(at("d1.txt"), "x");
  const b = await trash.moveToTrash(at("d2.txt"), "x");
  for (const id of ["../safe", "", "..", "."]) assert.throws(() => trash.deleteForever(id));
  assert.ok(has("safe/x.txt"));
  trash.deleteForever(a.id);
  assert.deepEqual(trash.listTrash().filter(t => [a.id, b.id].includes(t.id)).map(t => t.id), [b.id]);
  assert.ok(trash.emptyTrash() >= 1);
  assert.deepEqual(trash.listTrash(), []);
  assert.deepEqual(fs.readdirSync(TRASH_DIR), []);
});

test("if the trash list can't be saved, the file stays where it was", async () => {
  // Otherwise it sits in the trash with nothing pointing at it, and the hourly cleanup deletes it for good.
  put("important.txt", "keep me");
  const block = path.join(CONFIG, `data.json.${process.pid}.tmp`);
  fs.mkdirSync(block); // the data file is written here first, so this makes saving fail
  try { await assert.rejects(trash.moveToTrash(at("important.txt"), "x")); }
  finally { fs.rmdirSync(block); }
  trash.purgeOldTrash();
  assert.equal(has("important.txt"), true);
  assert.equal(read("important.txt"), "keep me");
});

test("something from another disk can be deleted and restored", async t => {
  put("usb/film.txt", "film");
  put("usb/album/song.txt", "song");
  twoDisks(t);
  const file = await trash.moveToTrash(at("usb", "film.txt"), "x");
  const folder = await trash.moveToTrash(at("usb", "album"), "x");
  assert.equal(has("usb/film.txt") || has("usb/album"), false);
  await trash.restoreFromTrash(file.id);
  await trash.restoreFromTrash(folder.id);
  assert.equal(read("usb/film.txt"), "film");
  assert.equal(read("usb/album/song.txt"), "song");
  assert.deepEqual(trash.listTrash(), []);
});

test("cleanup leaves a delete that is still copying alone, then clears old leftovers", () => {
  const copying = path.join(TRASH_DIR, "11111111-1111-4111-8111-111111111111");
  fs.mkdirSync(copying, { recursive: true });
  fs.writeFileSync(path.join(copying, "big.mkv"), "half");
  trash.purgeOldTrash();
  assert.ok(fs.existsSync(path.join(copying, "big.mkv")));
  trash.purgeOldTrash(Date.now() + 2 * DAY);
  assert.equal(fs.existsSync(copying), false);
});
