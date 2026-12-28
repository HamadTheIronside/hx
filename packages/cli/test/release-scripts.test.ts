// The maintainer's release checks: what may be tagged, and the scan for private values.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { denylist, scan } from "../scripts/leak-scan.ts";
import { checkNotes, checkTag } from "../scripts/publish-release.ts";

test("only a stable tag newer than the latest release, with finished notes, is released", () => {
  expect(() => checkTag("v1.10.0", "v1.9.3")).not.toThrow();
  for (const tag of ["v1.9.3", "v1.9.2", "1.10.0", "v1.10.0-rc.1", "v01.10.0"]) expect(() => checkTag(tag, "v1.9.3")).toThrow("newer than v1.9.3");
  expect(() => checkNotes("Fixes.\n", "v1.0.0")).not.toThrow();
  expect(() => checkNotes(" \n", "v1.0.0")).toThrow("empty");
  expect(() => checkNotes("DRAFT\nFixes.\n", "v1.0.0")).toThrow("DRAFT");
});

test("the leak scan reports private values by file, line and key path, and skips what is public", () => {
  const site = { mail: "someone@example.invalid", nodes: [{ name: "private-box" }], units: "alpha.timer,beta.timer", id: 1234567, short: "abc", role: "server" };
  expect(denylist(site).map(n => n.needle)).toEqual(["someone@example.invalid", "someone", "private-box", "alpha.timer,beta.timer", "alpha.timer", "beta.timer", "1234567"]);
  const root = mkdtempSync(join(tmpdir(), "hx-leak-"));
  try {
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules/dep.js"), "private-box");
    writeFileSync(join(root, "LICENSE"), "Copyright (c) 2026 someone\n");
    writeFileSync(join(root, "notes.md"), "abc server\nssh Private-Box\n");
    expect(scan(root, site)).toEqual([{ file: "notes.md", line: 2, key: "nodes[0].name" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
