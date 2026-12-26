import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FILES, OUTSIDE, at, put, read } from "./helpers.mjs";

const lib = await import("../lib/fs.ts");

test("ordinary paths land inside the files folder", () => {
  assert.equal(lib.resolveSafePath("a/b.txt"), at("a", "b.txt"));
  assert.equal(lib.resolveSafePath("/a/b.txt"), at("a", "b.txt"));
  assert.equal(lib.resolveSafePath("a\\b.txt"), at("a", "b.txt"));
  assert.equal(lib.resolveSafePath(""), FILES);
  assert.equal(lib.resolveSafePath("a/../b.txt"), at("b.txt"));
});

test("paths that climb out are refused", () => {
  for (const p of ["..", "../outside/x", "a/../../x", "..\\outside", "/../x", "a\0b", `../${path.basename(FILES)}-other/x`]) {
    assert.throws(() => lib.resolveSafePath(p), undefined, p);
  }
  for (const p of [{}, ["a"], 5]) assert.throws(() => lib.resolveSafePath(p));
});

test("the trash and half-finished uploads can't be reached by path", () => {
  for (const p of [".skybit-trash", ".skybit-trash/x/y.txt", "a/../.skybit-trash/x", ".skybit-uploads/x.part"]) {
    assert.throws(() => lib.resolveSafePath(p), undefined, p);
  }
});

test("the files folder itself can't be deleted, moved or renamed", () => {
  for (const p of ["", "/", ".", "a/.."]) assert.throws(() => lib.resolveEntryPath(p), /root folder/);
});

test("a link that leads outside the files folder is refused", () => {
  fs.writeFileSync(path.join(OUTSIDE, "secret.txt"), "secret");
  fs.symlinkSync(OUTSIDE, at("link"), "junction");
  assert.throws(() => lib.resolveSafePath("link/secret.txt"), /blocked/);
  assert.throws(() => lib.resolveSafePath("link/new.txt"), /blocked/);
});

test("file names can't hold separators or dots that walk up", () => {
  for (const n of ["", " ", ".", "..", "a/b", "a\\b", "a\0", "x".repeat(256), null, 3]) assert.equal(lib.isSafeName(n), false, String(n));
  for (const n of ["a.txt", ".env", "..a", "Été 1.jpg"]) assert.equal(lib.isSafeName(n), true, n);
});

test("a taken name gets a number before the extension", () => {
  put("n/a.txt");
  assert.equal(lib.getUniquePath(at("n", "b.txt")), at("n", "b.txt"));
  assert.equal(lib.getUniquePath(at("n", "a.txt")), at("n", "a (1).txt"));
  put("n/a (1).txt");
  assert.equal(lib.getUniquePath(at("n", "a.txt")), at("n", "a (2).txt"));
});

test("copying a folder keeps everything, and never into itself", async () => {
  put("tree/one.txt", "1");
  put("tree/deep/two.txt", "2");
  await lib.copyRecursive(at("tree"), at("tree2"));
  assert.equal(read("tree2/one.txt") + read("tree2/deep/two.txt"), "12");
  await assert.rejects(lib.copyRecursive(at("tree"), at("tree", "deep", "again")), /into itself/);
});
