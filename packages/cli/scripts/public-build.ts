// Build the public hx client and host: no site configuration, no embedded fleet contracts.
//   bun scripts/public-build.ts --bundle [--outfile dist/hx-public.js]     a Bun bundle (needs bun to run)
//   bun scripts/public-build.ts [--target bun-linux-x64] [--outfile dist/hx]   one standalone executable
//   bun scripts/public-build.ts --release dist/release                       every release target + checksums.txt
// The version is HX_VERSION from the environment, else <commit date (UTC)>-<short sha> from git.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Release targets: asset name -> Bun compile target. */
export const RELEASE_TARGETS = {
  "hx-linux-x64": "bun-linux-x64",
  "hx-linux-arm64": "bun-linux-arm64",
  "hx-darwin-arm64": "bun-darwin-arm64",
} as const;

const root = resolve(import.meta.dir, "..");

function gitVersion(): string {
  const run = (a: string[]) => Bun.spawnSync(["git", ...a], { cwd: root, env: { ...process.env, TZ: "UTC" }, stderr: "ignore" }).stdout.toString().trim();
  const sha = run(["rev-parse", "--short=7", "HEAD"]);
  const date = run(["log", "-1", "--format=%cd", "--date=format-local:%Y.%m.%d"]);
  return sha && date ? `${date}-${sha}` : "dev";
}

/** Shared build options: the public entry point, with the embedded contracts swapped for none. */
export function publicBuildConfig(version: string, bundled: boolean): Bun.BuildConfig {
  return {
    entrypoints: [resolve(root, "src/public.ts")],
    target: "bun", minify: true,
    // HX_UPDATE_URL: the signed update channel this build trusts (docs/update-channel.md); the public release workflow sets
    // https://github.com/HamadTheIronside/hx/releases/download. Empty disables updates.
    define: { HX_PUBLIC: "true", HX_VERSION: JSON.stringify(version), HX_BUNDLED: String(bundled), HX_UPDATE_URL: JSON.stringify(process.env.HX_UPDATE_URL ?? "") },
    plugins: [{
      name: "runtime-only-contracts",
      setup(builder) {
        builder.onResolve({ filter: /\/embedded\.ts$/ }, () => ({ path: resolve(root, "src/no-contracts.ts") }));
      },
    }],
  };
}

async function run(config: Bun.BuildConfig) {
  const result = await Bun.build(config);
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
}

export async function buildBundle(outfile: string, version: string) {
  mkdirSync(dirname(outfile), { recursive: true });
  await run({ ...publicBuildConfig(version, true), outdir: dirname(outfile), naming: basename(outfile) });
}

export async function compile(outfile: string, version: string, target?: string) {
  mkdirSync(dirname(outfile), { recursive: true });
  await run({ ...publicBuildConfig(version, false), compile: { outfile, ...(target ? { target: target as Bun.Build.CompileTarget } : {}) } });
}

/** Every release target into `dir`, with a sha256sum-compatible checksums.txt. */
export async function buildRelease(dir: string, version: string) {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const [name, target] of Object.entries(RELEASE_TARGETS)) {
    const file = join(dir, name);
    await compile(file, version, target);
    lines.push(`${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${name}`);
    console.log(`built ${file}`);
  }
  writeFileSync(join(dir, "checksums.txt"), lines.join("\n") + "\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const version = process.env.HX_VERSION || gitVersion();
  // Compile in a private temp directory; Bun may write transpile caches there.
  const scratch = mkdtempSync(join(tmpdir(), "hx-build-"));
  process.env.TMPDIR = process.env.BUN_TMPDIR = scratch;
  try {
    const release = opt("release");
    if (release) await buildRelease(resolve(release), version);
    else if (args.includes("--bundle")) {
      const outfile = resolve(opt("outfile") ?? resolve(root, "dist/hx-public.js"));
      await buildBundle(outfile, version);
      console.log(`built public bundle ${outfile} (version ${version})`);
    } else {
      const outfile = resolve(opt("outfile") ?? resolve(root, "dist/hx"));
      await compile(outfile, version, opt("target"));
      console.log(`built ${outfile} (version ${version})`);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
