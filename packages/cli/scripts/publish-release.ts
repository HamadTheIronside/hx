// Publish a release from this repository (docs/releasing.md): tag main, wait for the release workflow, sign the
// update channel here, publish it and verify the release, npm and the site. The tag is the only version written.
//   bun run release:publish vX.Y.Z     (from the repository root)
//   bun run release:publish --dry-run  check the latest release: no tag, no signing key, no workflow run
// Environment:
//   HX_RELEASE_KEY_SOPS  path of the SOPS-encrypted release private key (not needed for --dry-run)
//   HX_LEAK_SCAN_SITE    optional path of a site.json; its private values must not appear in this checkout
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setInterval } from "node:timers/promises";
import root from "../src/update-channel/trust-root.json";
import { leakScan } from "./leak-scan.ts";

const repo = root.repository.replace("https://github.com/", "");
const cli = join(import.meta.dir, "..");
const targets = ["linux-x64", "linux-arm64", "darwin-arm64"];
// `gh attestation` needs a newer gh than some distributions package, so such a
// host runs this official build, checked against its pinned digest.
const ghVersion = "2.107.0";
const ghBuilds = {
  x64: ["amd64", "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270"],
  arm64: ["arm64", "2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f"],
} as const;
let ghBin = "gh";

function useAttestingGh(dir: string) {
  const help = Bun.spawnSync(["gh", "attestation", "verify", "--help"]);
  if (help.success && help.stdout.toString().includes("--source-digest")) return;
  if (process.platform !== "linux") throw Error("Install gh " + ghVersion + " or newer");
  const [arch, sha256] = ghBuilds[process.arch === "arm64" ? "arm64" : "x64"];
  const name = `gh_${ghVersion}_linux_${arch}`;
  const tar = join(dir, name + ".tar.gz");
  run("curl", "-fsSL", "-o", tar, `https://github.com/cli/cli/releases/download/v${ghVersion}/${name}.tar.gz`);
  if (new Bun.CryptoHasher("sha256").update(readFileSync(tar)).digest("hex") !== sha256)
    throw Error("The gh download does not match its pinned digest");
  run("tar", "-xzf", tar, "-C", dir);
  ghBin = join(dir, name, "bin/gh");
}

function run(...cmd: string[]) {
  const [bin, ...rest] = cmd as [string, ...string[]];
  const result = Bun.spawnSync([bin === "gh" ? ghBin : bin, ...rest], { cwd: cli, stderr: "inherit" });
  if (!result.success) throw Error(cmd.slice(0, 3).join(" ") + " failed");
  return result.stdout.toString().trim();
}
const gh = (...args: string[]) => run("gh", ...args, "-R", repo);
const api = (path: string, ...args: string[]) => run("gh", "api", "repos/" + repo + "/" + path, ...args);
const sign = (...args: string[]) => run(process.execPath, "scripts/release-sign.ts", ...args);
const decrypt = ["sops", "decrypt", "--input-type", "binary", "--output-type", "binary"];

export function checkTag(tag: string, latest: string) {
  const stable = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
  if (!stable.test(tag) || !stable.test(latest) || Bun.semver.order(tag.slice(1), latest.slice(1)) <= 0)
    throw Error("Expected a stable vX.Y.Z newer than " + latest);
}

/** The notes are the GitHub release body as written, so a draft marker left in them would be published. */
export function checkNotes(notes: string, tag: string) {
  if (!notes.trim()) throw Error("docs/releases/" + tag + ".md is empty");
  if (/\bDRAFT\b/.test(notes)) throw Error("docs/releases/" + tag + ".md still says DRAFT; remove the marker before releasing");
}

async function observe(label: string, read: () => boolean, seconds = 600) {
  console.log("Checking", label);
  if (read()) return;
  const deadline = Date.now() + seconds * 1000;
  for await (const _ of setInterval(10000)) {
    if (read()) return;
    if (Date.now() >= deadline) throw Error("Timed out waiting for " + label);
  }
}

/** The SOPS file holding the release key, checked to decrypt before anything is tagged. */
function releaseKey() {
  const path = process.env.HX_RELEASE_KEY_SOPS;
  if (!path || !existsSync(path)) throw Error("Set HX_RELEASE_KEY_SOPS to the SOPS-encrypted release key");
  const file = resolve(path);
  run(...decrypt, "--output", "/dev/null", file);
  return file;
}

async function release(args: string[]) {
  const dry = args[0] === "--dry-run";
  if (args.length !== 1) throw Error("Expected vX.Y.Z or --dry-run");
  const site = process.env.HX_LEAK_SCAN_SITE;
  if (!site) console.log("Leak scan skipped: HX_LEAK_SCAN_SITE is not set");
  else if (!leakScan(resolve(site))) throw Error("The leak scan found private values");
  const latest = api("releases/latest", "--jq", ".tag_name");
  const tag = dry ? latest : args[0]!;
  if (!dry) checkTag(tag, latest);
  const sha = api("commits/" + (dry ? tag : "main"), "--jq", ".sha");
  const version = tag.slice(1);
  console.log(dry ? "Read-only rehearsal" : "Releasing", repo, tag, sha);
  let key = "";
  if (!dry) {
    // This checkout signs, verifies and is leak-scanned, so it must be what gets tagged.
    if (run("git", "rev-parse", "HEAD") !== sha || run("git", "status", "--porcelain", "--untracked-files=no"))
      throw Error("Check out a clean " + sha + " (the head of main) first");
    checkNotes(api("contents/docs/releases/" + tag + ".md?ref=" + sha, "-H", "Accept: application/vnd.github.raw+json"), tag);
    key = releaseKey();
    console.log(sign("next", "--version", tag));
    api("git/refs", "-f", "ref=refs/tags/" + tag, "-f", "sha=" + sha);
  }
  let id = "";
  await observe("tag build", () => {
    id = api("actions/workflows/release.yml/runs?event=push&head_sha=" + sha,
      "--jq", '.workflow_runs | map(select(.head_branch == "' + tag + '")) | first | .id // empty');
    return !!id;
  });
  const watch = (runId: string) => {
    console.log(root.repository + "/actions/runs/" + runId);
    if (gh("run", "view", runId, "--json", "conclusion", "--jq", ".conclusion") !== "success")
      gh("run", "watch", runId, "--exit-status");
  };
  watch(id);
  const d = mkdtempSync(join(tmpdir(), "hx-release-"));
  try {
    const assets = join(d, tag);
    gh("release", "download", tag, "-D", assets, ...targets.flatMap(t => ["-p", "hx-" + t]));
    for (const t of targets) gh("attestation", "verify", join(assets, "hx-" + t),
      "--source-ref", "refs/tags/" + tag, "--source-digest", sha,
      "--signer-workflow", repo + "/.github/workflows/release.yml");
    const verify = (dir: string) => {
      for (const t of targets) {
        const [os, arch] = t.split("-");
        const result = sign("verify", "--dir", dir, "--platform", os!, "--arch", arch!);
        if (!result.includes("stable " + version + " #") || !result.includes("commit " + sha + ","))
          throw Error("Unexpected signed version or commit");
        console.log(result);
      }
    };
    if (!dry) {
      if (api("releases/latest", "--jq", ".tag_name") !== tag) throw Error("Latest release changed");
      const out = join(d, "signed");
      run("bash", "-euo", "pipefail", "-c", decrypt.join(" ") + ' "$1" | "${@:2}"',
        "sign", key, process.execPath, "scripts/release-sign.ts", "release", "--version", tag, "--dir", assets,
        "--out", out, "--commit", sha, "--builder", root.repository + "/actions/runs/" + id, "--release-key", "-");
      verify(out);
      const encoded = (path: string) => readFileSync(join(out, path)).toString("base64");
      const dispatch = api("actions/workflows/release.yml/dispatches", "-f", "ref=main", "-F", "return_run_details=true",
        "-f", "inputs[tag]=" + tag, "-f", "inputs[channel]=stable", "-f", "inputs[attestation]=" + encoded(tag + "/attestation.json"),
        "-f", "inputs[manifest]=" + encoded("channel/stable.json"), "--jq", ".workflow_run_id");
      watch(dispatch);
    }
    gh("release", "download", tag, "-D", assets, "-p", "attestation.json");
    gh("release", "download", "channel", "-D", join(d, "channel"), "-p", "stable.json");
    verify(d);
    const page = "https://" + repo.toLowerCase().replace("/", ".github.io/") + "/";
    await observe("npm SDK and live site", () => {
      const sdk = JSON.parse(run("curl", "-fsSL", "https://registry.npmjs.org/@hx-exec%2fsdk"));
      return sdk.versions[version]?.version === version && run("curl", "-fsSL", page).includes(root.repository + "/tree/" + tag + "/");
    }, dry ? 0 : 900);
    console.log("Verified", tag, page);
  } finally { rmSync(d, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const tools = mkdtempSync(join(tmpdir(), "hx-release-gh-"));
  try {
    useAttestingGh(tools);
    await release(process.argv.slice(2));
  } catch (e) {
    console.error(`publish-release: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally { rmSync(tools, { recursive: true, force: true }); }
}
