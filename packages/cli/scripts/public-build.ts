// Build the public hx client and host: no site configuration, no embedded fleet contracts.
//   bun scripts/public-build.ts --bundle [--outfile dist/hx-public.js]     a Bun bundle (needs bun to run)
//   bun scripts/public-build.ts [--target bun-linux-x64] [--outfile dist/hx]   one standalone executable
//   bun scripts/public-build.ts --release dist/release                       every release target + checksums.txt
//   bun scripts/public-build.ts --print release-version|channel-url          what a release build would embed
// Nothing here is a literal. A release build's version is its release tag (vX.Y.Z): HX_VERSION, which the release
// workflow sets from the pushed tag, else a v* tag on HEAD; there is no version in any package.json. Its update channel
// is the GitHub Releases of the trust root's repository (HX_UPDATE_URL overrides). Other builds are versioned
// <commit date (UTC)>-<short sha> from git and embed no channel.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import trustRoot from "../src/update-channel/trust-root.json" with { type: "json" };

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

/** The `v*` release tag on HEAD, if any. */
function tagAtHead(): string | undefined {
  const r = Bun.spawnSync(["git", "describe", "--tags", "--exact-match", "--match", "v[0-9]*", "HEAD"], { cwd: root, stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() || undefined : undefined;
}

/** A release build's version, from its tag: `HX_VERSION` (the pushed tag, in CI), else a `v*` tag on HEAD. */
export function releaseVersion(env: Record<string, string | undefined> = process.env, tag: () => string | undefined = tagAtHead): string {
  const raw = env.HX_VERSION || tag();
  if (!raw) throw new Error("a release build is versioned by its tag: set HX_VERSION=vX.Y.Z or build at a commit tagged vX.Y.Z");
  const version = raw.replace(/^v/, "");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(version)) throw new Error(`not a release version: ${raw}`);
  return version;
}

/**
 * The update channel a build embeds. `HX_UPDATE_URL` wins when set (empty: none). Otherwise a release build uses the
 * GitHub Releases of the trust root's repository, the repository every release attestation must name, so the
 * channel and the trust root cannot drift apart; other builds, and a trust root that is not on GitHub, embed none.
 */
export function channelUrl(release: boolean, env: Record<string, string | undefined> = process.env, repository: string = trustRoot.repository): string {
  if (env.HX_UPDATE_URL !== undefined) return env.HX_UPDATE_URL.replace(/\/+$/, "");
  return release && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) ? `${repository}/releases/download` : "";
}

/** Shared build options: the public entry point, with the embedded contracts swapped for none. */
export function publicBuildConfig(version: string, bundled: boolean, updateUrl = channelUrl(false)): Bun.BuildConfig {
  return {
    entrypoints: [resolve(root, "src/public.ts")],
    target: "bun", minify: true,
    // HX_UPDATE_URL: the signed update channel this build trusts (docs/update-channel.md); empty disables updates.
    define: { HX_PUBLIC: "true", HX_VERSION: JSON.stringify(version), HX_BUNDLED: String(bundled), HX_UPDATE_URL: JSON.stringify(updateUrl) },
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

export async function compile(outfile: string, version: string, target?: string, updateUrl = channelUrl(false)) {
  mkdirSync(dirname(outfile), { recursive: true });
  await run({ ...publicBuildConfig(version, false, updateUrl), compile: { outfile, ...(target ? { target: target as Bun.Build.CompileTarget } : {}) } });
}

/** Every release target into `dir`, with a sha256sum-compatible checksums.txt. */
export async function buildRelease(dir: string, version = releaseVersion(), updateUrl = channelUrl(true)) {
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const [name, target] of Object.entries(RELEASE_TARGETS)) {
    const file = join(dir, name);
    await compile(file, version, target, updateUrl);
    lines.push(`${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${name}`);
    console.log(`built ${file}`);
  }
  writeFileSync(join(dir, "checksums.txt"), lines.join("\n") + "\n");
  console.log(`release ${version}, update channel ${updateUrl || "(none)"}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const print = opt("print");
  if (print) {
    try {
      const value = print === "release-version" ? releaseVersion() : print === "channel-url" ? channelUrl(true) : undefined;
      if (value === undefined) throw new Error("--print takes release-version or channel-url");
      console.log(value);
      process.exit(0);
    } catch (e) { console.error(`public-build: ${(e as Error).message}`); process.exit(1); }
  }
  const version = process.env.HX_VERSION || gitVersion();
  // Compile in a private temp directory; Bun may write transpile caches there.
  const scratch = mkdtempSync(join(tmpdir(), "hx-build-"));
  process.env.TMPDIR = process.env.BUN_TMPDIR = scratch;
  try {
    const release = opt("release");
    if (release) await buildRelease(resolve(release));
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
