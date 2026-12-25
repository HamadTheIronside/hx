import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicMain } from "../src/public.ts";
import { makeKit, tsStatus } from "./helpers.ts";

test("cp and sync refuse a destination inside a Nextcloud data directory unless allowed", async () => {
  const root = mkdtempSync(join(tmpdir(), "hx-nextcloud-"));
  const source = join(root, "source");
  const files = join(root, "data", "owner", "files");
  mkdirSync(files, { recursive: true });
  mkdirSync(source);
  writeFileSync(join(source, "a.pdf"), "hello");
  writeFileSync(join(root, "data", ".ncdata"), "");
  const k = makeKit({ status: tsStatus([{ name: "local", self: true }]) });
  const run = async (argv: string[]) => {
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };
  k.deps.exec = run;
  k.deps.spawn = async (argv) => { k.spawned.push(argv); return (await run(argv)).code; };
  try {
    // An existing folder, and one that does not exist yet.
    for (const args of [["cp", source, files], ["sync", source, join(files, "new", "folder")]]) {
      await expect(publicMain(args, k.deps)).rejects.toThrow("nothing was copied");
    }
    expect(k.spawned).toHaveLength(0);
    expect(readdirSync(files)).toEqual([]);
    expect(await publicMain(["cp", source, files, "--allow-nextcloud-data"], k.deps)).toBe(0);
    expect(readFileSync(join(files, "source", "a.pdf"), "utf8")).toBe("hello");
    // A folder copied to a destination that does not exist yet.
    expect(await publicMain(["cp", source, join(root, "elsewhere")], k.deps)).toBe(0);
    expect(existsSync(join(root, "elsewhere", "a.pdf"))).toBe(true);
  } finally { k.cleanup(); rmSync(root, { recursive: true, force: true }); }
});
