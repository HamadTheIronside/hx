// Personal environment for any user: repository forms, precedence, prompts, consent and per-OS package managers.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRepo, sameOrigin } from "../src/dotfiles-repo.ts";
import { parseMeArgs, resolveRepo, setupEnvironment } from "../src/environment.ts";
import type { Platform } from "../src/init.ts";
import { publicMain } from "../src/public.ts";
import { readClientConfig, saveEnvironmentRepo } from "../src/public/login.ts";
import { makeKit } from "./helpers.ts";

const ubuntu: Platform = { family: "debian", id: "ubuntu", apt: { dist: "ubuntu", codename: "noble" }, pretty: "Ubuntu 24.04" };
const fedora: Platform = { family: "fedora", id: "fedora", pretty: "Fedora" };
const macos: Platform = { family: "macos", id: "macos", pretty: "macOS" };
const arch: Platform = { family: "arch", id: "arch", pretty: "Arch Linux" };

describe("repository forms", () => {
  const home = "/home/alice";
  test.each([
    ["octo/dots", "https://github.com/octo/dots", "octo/dots", true],
    ["https://github.com/Octo/dots.git", "https://github.com/Octo/dots", "Octo/dots", true],
    ["https://github.com/octo/dots/", "https://github.com/octo/dots", "octo/dots", true],
    ["git@github.com:octo/dots.git", "git@github.com:octo/dots.git", "octo/dots", false],
    ["ssh://git@github.com/octo/dots", "ssh://git@github.com/octo/dots", "octo/dots", false],
    ["https://gitlab.com/octo/dots.git", "https://gitlab.com/octo/dots.git", undefined, false],
    ["git@codeberg.org:octo/dots.git", "git@codeberg.org:octo/dots.git", undefined, false],
    ["file:///srv/git/dots.git", "file:///srv/git/dots.git", undefined, false],
    ["/srv/git/dots", "/srv/git/dots", undefined, false],
    ["~/src/dots", "/home/alice/src/dots", undefined, false],
    ["./dots", "/work/dots", undefined, false],
    ["../dots", "/dots", undefined, false],
  ])("%s", (raw, url, github, https) => {
    const repo = parseRepo(raw, home, "/work");
    expect(repo.url).toBe(url);
    expect(repo.github).toBe(github);
    expect(repo.https).toBe(https);
  });

  test.each(["dots", "", "  ", "-x", "octo/", "github.com/octo/dots", "octo/dots/extra"])("rejects %j with the accepted forms", (raw) => {
    expect(() => parseRepo(raw, home)).toThrow("use owner/repo, a git URL");
  });

  test("a GitHub checkout matches any spelling of its origin; others match exactly", () => {
    const hub = parseRepo("octo/dots", home);
    for (const origin of ["https://github.com/octo/dots.git", "git@github.com:Octo/Dots", "ssh://git@github.com/octo/dots\n"]) expect(sameOrigin(hub, origin)).toBe(true);
    expect(sameOrigin(hub, "https://github.com/other/dots")).toBe(false);
    const local = parseRepo("/srv/dots", home);
    expect(sameOrigin(local, "/srv/dots")).toBe(true);
    expect(sameOrigin(local, "file:///srv/dots")).toBe(true);
    expect(sameOrigin(local, "/srv/other")).toBe(false);
  });
});

function writeConfig(home: string, value: unknown) {
  mkdirSync(join(home, ".config", "hx"), { recursive: true });
  writeFileSync(join(home, ".config", "hx", "config.json"), JSON.stringify(value));
}

describe("which repository wins", () => {
  test("--dotfiles, then HX_DOTFILES_REPO, then the client config, then the site", async () => {
    const k = makeKit({ env: { HX_DOTFILES_REPO: "env/dots" } });
    try {
      writeConfig(k.home, { environment: { repo: "config/dots" } });
      const site = { repo: "site/dots" };
      expect(await resolveRepo(k.deps, "flag/dots", site)).toMatchObject({ repo: { spec: "flag/dots" }, from: "--dotfiles" });
      expect(await resolveRepo(k.deps, undefined, site)).toMatchObject({ repo: { spec: "env/dots" }, from: "HX_DOTFILES_REPO" });
      delete k.deps.env.HX_DOTFILES_REPO;
      expect(await resolveRepo(k.deps, undefined, site)).toMatchObject({ repo: { spec: "config/dots" }, from: join(k.home, ".config/hx/config.json") });
      writeConfig(k.home, { login: "alice" });
      expect(await resolveRepo(k.deps, undefined, site)).toMatchObject({ repo: { spec: "site/dots" }, from: "site config" });
      expect(await resolveRepo(k.deps, undefined, {})).toBeUndefined();
    } finally { k.cleanup(); }
  });

  test("a bad environment entry in the client config is an error, never a silent fallback", async () => {
    const k = makeKit();
    try {
      writeConfig(k.home, { environment: { repo: "not a repo" } });
      await expect(readClientConfig(k.deps)).rejects.toThrow("environment.repo: not a dotfiles repository");
      writeConfig(k.home, { environment: { url: "octo/dots" } });
      await expect(readClientConfig(k.deps)).rejects.toThrow("unknown key environment.url");
      writeConfig(k.home, { environment: "octo/dots" });
      await expect(resolveRepo(k.deps, undefined, { repo: "site/dots" })).rejects.toThrow("environment must be an object");
    } finally { k.cleanup(); }
  });

  test("saving the repository keeps every other setting in the file", async () => {
    const k = makeKit();
    try {
      writeConfig(k.home, { login: "alice", update: { channel: "stable" } });
      const path = await saveEnvironmentRepo(k.deps, "octo/dots");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ login: "alice", update: { channel: "stable" }, environment: { repo: "octo/dots" } });
      expect((await readClientConfig(k.deps)).login).toBe("alice");
    } finally { k.cleanup(); }
  });
});

describe("me arguments", () => {
  const usage = "usage: hx me";
  test("profile and repository are local flags; a remote run takes only --dry-run", () => {
    expect(parseMeArgs(["apply", "--profile", "dev", "--dotfiles=octo/dots", "--dry-run"], false, usage)).toEqual({ action: "apply", dry: true, profile: "dev", repo: "octo/dots" });
    expect(parseMeArgs(["status", "--profile=server"], false, usage)).toMatchObject({ profile: "server" });
    for (const bad of [["apply", "--profile", "laptop"], ["apply", "--dotfiles"], ["apply", "--dotfiles", "--dry-run"], ["sync"], ["apply", "--json"]]) {
      expect(() => parseMeArgs(bad, false, usage)).toThrow(usage);
    }
    expect(() => parseMeArgs(["apply", "--dotfiles", "octo/dots"], true, usage)).toThrow(usage);
    expect(() => parseMeArgs(["diff", "--dry-run"], false, usage)).toThrow("--dry-run is only for me apply");
  });
});

interface Sys {
  platform?: string;
  arch?: string;
  data?: string;
  installed?: string[];
  ghAuthed?: boolean;
  origin?: string;
  cloneCode?: number;
  answers?: string[];
  prompt?: boolean;
  tty?: boolean;
  env?: Record<string, string>;
  osRelease?: string;
}

/** A device for setupEnvironment: chezmoi and git present unless `installed` says otherwise; a clone creates the source. */
function device(s: Sys = {}) {
  const installed = new Set(s.installed ?? ["git", "chezmoi", "curl", "tar"]);
  let cloned = s.origin !== undefined;
  let origin = s.origin ?? "";
  const k = makeKit({
    platform: s.platform ?? "linux", arch: s.arch ?? "x64", tty: s.tty ?? false, promptAnswer: s.prompt ?? false, answers: s.answers, env: s.env,
    exec: (argv) => {
      const [cmd, a, b] = argv;
      const src = join(k.home, ".local/share/chezmoi");
      const res = (code: number, stdout = "") => ({ code, stdout, stderr: "" });
      if (cmd === "test" && b === join(src, ".git")) return res(cloned ? 0 : 1);
      if (cmd === "test" && b === src) return res(cloned ? 0 : 1);
      if (cmd === "test" && a === "-f" && b === join(src, ".chezmoidata.toml")) return res(cloned && s.data !== undefined ? 0 : 1);
      if (cmd === "cat" && a === join(src, ".chezmoidata.toml")) return res(0, s.data ?? "");
      if (cmd === "cat" && a === "/etc/os-release") return res(0, s.osRelease ?? "ID=ubuntu\nID_LIKE=debian\nPRETTY_NAME=\"Ubuntu 24.04\"\n");
      if (cmd === "git" && argv.includes("get-url")) return res(origin ? 0 : 2, origin ? `${origin}\n` : "");
      if (a === "--version") return res(installed.has(cmd!.split("/").pop()!) && (cmd === "chezmoi" || !cmd!.endsWith("/chezmoi")) ? 0 : 127);
      if (cmd === "gh" && a === "auth") return res(s.ghAuthed ? 0 : 1);
      if (cmd === "id") return res(0, "alice\n");
      if (cmd === "getent") return res(0, "alice:x:1000:1000::/home/alice:/bin/bash\n");
      if (cmd === "dscl") return res(0, "UserShell: /bin/zsh\n");
      if (cmd === "sudo") return res(0);
      // Login-shell probe: every declared tool missing.
      if (cmd === "env" && a === "-i") {
        const last = argv.at(-1)!;
        const tools = last.slice(last.lastIndexOf("hx-me") + 5).replace(/^'/, "").trim().split(/\s+/).filter(Boolean);
        return res(0, ["", "hx-me-inventory", "/usr/bin:/bin", "", ...tools.map(() => "\t"), "", ""].join("\0"));
      }
      return undefined;
    },
    spawn: (argv) => {
      if (argv.includes("hx-chezmoi")) installed.add("chezmoi");
      if (argv.includes("clone")) {
        const code = s.cloneCode ?? 0;
        if (!code) { cloned = true; origin = argv.at(-1) === join(k.home, ".local/share/chezmoi") ? argv.at(-2)! : argv[3]!; }
        if (argv[0] === "gh") { cloned = true; origin = argv[3]!; return 0; }
        return code;
      }
      return 0;
    },
  });
  const ran = (pred: (argv: string[]) => boolean) => k.spawned.filter(pred);
  const applied = () => ran((argv) => argv[0] === "env" && argv.includes("apply")).length > 0;
  return { k, ran, applied };
}

describe("setting up a fresh public user", () => {
  test("without a repository and without a terminal: exit 2, naming every way to configure one", async () => {
    const { k } = device();
    try {
      const error = await setupEnvironment(k.deps, ubuntu, false).catch((e) => e);
      expect(error.code).toBe(2);
      expect(error.message).toContain("pass --dotfiles <repo>, set HX_DOTFILES_REPO, or set environment.repo in");
      expect(k.spawned).toEqual([]);
    } finally { k.cleanup(); }
  });

  test("asks for the repository, rejects a bad answer, clones a public one anonymously, saves it and applies", async () => {
    const { k, ran, applied } = device({ tty: true, answers: ["dots", "octo/dots"] });
    try {
      expect(await setupEnvironment(k.deps, ubuntu, true)).toBe(0);
      expect(k.asked).toHaveLength(2);
      expect(k.err()).toContain('not a dotfiles repository: "dots"');
      expect(ran((a) => a.includes("clone"))).toEqual([["env", "GIT_TERMINAL_PROMPT=0", "git", "clone", "--", "https://github.com/octo/dots", join(k.home, ".local/share/chezmoi")]]);
      expect(ran((a) => a[0] === "gh")).toEqual([]);
      expect((await readClientConfig(k.deps)).environment).toEqual({ repo: "octo/dots" });
      expect(k.out()).toContain(`Saved dotfiles repository octo/dots to ${join(k.home, ".config/hx/config.json")}`);
      expect(applied()).toBe(true);
    } finally { k.cleanup(); }
  });

  test("an empty answer skips the environment and exits 0", async () => {
    const { k } = device({ tty: true, answers: [""] });
    try {
      expect(await setupEnvironment(k.deps, ubuntu, true)).toBe(0);
      expect(k.out()).toContain("Skipped environment setup");
      expect(k.spawned).toEqual([]);
    } finally { k.cleanup(); }
  });

  test("a private repository asks before any GitHub sign-in; declining starts no gh and saves nothing", async () => {
    const { k, ran, applied } = device({ tty: true, cloneCode: 128, prompt: false });
    try {
      expect(await setupEnvironment(k.deps, ubuntu, true, { repo: "octo/private" })).toBe(0);
      expect(ran((a) => a[0] === "gh")).toEqual([]);
      expect(k.out()).toContain("Skipped GitHub sign-in; dotfiles not cloned");
      expect(await readClientConfig(k.deps)).not.toHaveProperty("environment");
      expect(applied()).toBe(false);
    } finally { k.cleanup(); }
  });

  test("accepting sign-in installs gh when missing, signs in and clones with gh", async () => {
    const { k, ran, applied } = device({ tty: true, cloneCode: 128, prompt: true, installed: ["git", "chezmoi"] });
    try {
      expect(await setupEnvironment(k.deps, fedora, true, { repo: "octo/private" })).toBe(0);
      expect(ran((a) => a.includes("gh") && a.includes("install"))).toEqual([["sudo", "dnf", "install", "-y", "gh"]]);
      expect(ran((a) => a[0] === "gh").map((a) => a.slice(0, 3))).toEqual([["gh", "auth", "login"], ["gh", "repo", "clone"]]);
      expect(applied()).toBe(true);
    } finally { k.cleanup(); }
  });

  test("headless with a private repository fails with the sign-in command", async () => {
    const { k } = device({ cloneCode: 128 });
    try {
      await expect(setupEnvironment(k.deps, ubuntu, false, { repo: "octo/private" })).rejects.toThrow("needs gh login: octo/private did not clone anonymously");
    } finally { k.cleanup(); }
  });

  test("already signed in to gh: clones with gh as before", async () => {
    const { k, ran } = device({ ghAuthed: true });
    try {
      expect(await setupEnvironment(k.deps, ubuntu, false, { repo: "octo/dots" })).toBe(0);
      expect(ran((a) => a.includes("clone"))[0]?.slice(0, 5)).toEqual(["gh", "repo", "clone", "https://github.com/octo/dots", join(k.home, ".local/share/chezmoi")]);
    } finally { k.cleanup(); }
  });

  test("a local path or another git host clones with plain git; a failure names the address", async () => {
    const local = device({ tty: true, env: { HX_DOTFILES_REPO: "/srv/dots" } });
    try {
      expect(await setupEnvironment(local.k.deps, ubuntu, true)).toBe(0);
      expect(local.ran((a) => a.includes("clone"))).toEqual([["git", "clone", "--", "/srv/dots", join(local.k.home, ".local/share/chezmoi")]]);
      // HX_DOTFILES_REPO is the environment's, not something to save.
      expect(await readClientConfig(local.k.deps)).not.toHaveProperty("environment");
    } finally { local.k.cleanup(); }
    const other = device({ cloneCode: 128 });
    try {
      await expect(setupEnvironment(other.k.deps, ubuntu, false, { repo: "https://gitlab.com/octo/dots.git" }))
        .rejects.toThrow("git clone https://gitlab.com/octo/dots.git failed (exit 128); check the address");
    } finally { other.k.cleanup(); }
  });

  test("an existing checkout of another repository is never overwritten", async () => {
    const { k } = device({ origin: "https://github.com/someone/else.git" });
    try {
      await expect(setupEnvironment(k.deps, ubuntu, false, { repo: "octo/dots" }))
        .rejects.toThrow("tracks https://github.com/someone/else.git, expected octo/dots (from --dotfiles)");
      expect(k.spawned).toEqual([]);
    } finally { k.cleanup(); }
  });

  test("no .chezmoidata.toml: nothing to install, chezmoi still applies", async () => {
    const { k, ran, applied } = device({ origin: "https://github.com/octo/dots" });
    try {
      expect(await setupEnvironment(k.deps, ubuntu, false, { repo: "octo/dots" })).toBe(0);
      expect(ran((a) => a.includes("install"))).toEqual([]);
      expect(applied()).toBe(true);
    } finally { k.cleanup(); }
  });

  test("a data file without an hx tool map is chezmoi's own data, not an error", async () => {
    const { k, applied } = device({ platform: "darwin", origin: "https://github.com/octo/dots", data: 'email = "a@example.com"\n[packages]\nbrews = ["fzf"]\n' });
    try {
      expect(await setupEnvironment(k.deps, macos, false, { repo: "octo/dots" })).toBe(0);
      expect(applied()).toBe(true);
    } finally { k.cleanup(); }
  });

  test("an OS without dnf, apt or Homebrew applies the dotfiles and says what it did not install", async () => {
    const data = '[sources.shared]\nfzf = { source = "system", package = "fzf", tier = "base" }\n';
    const { k, applied } = device({ origin: "https://github.com/octo/dots", data, osRelease: 'ID=arch\nPRETTY_NAME="Arch Linux"\n' });
    try {
      expect(await setupEnvironment(k.deps, arch, false, { repo: "octo/dots" })).toBe(0);
      expect(k.err()).toContain("Arch Linux has none of them, so install the tools in .chezmoidata.toml yourself");
      expect(applied()).toBe(true);
    } finally { k.cleanup(); }
  });
});

describe("macOS", () => {
  const data = '[sources.shared]\nfzf = { source = "system", package = "fzf", tier = "base" }\n[sources.fedora]\nfd = { source = "system", package = "fd-find", tier = "base" }\n';

  test("installs the pinned darwin chezmoi build when chezmoi is missing", async () => {
    const { k, ran } = device({ platform: "darwin", arch: "arm64", installed: ["git", "curl", "tar"], origin: "https://github.com/octo/dots" });
    try {
      expect(await setupEnvironment(k.deps, macos, false, { repo: "octo/dots" })).toBe(0);
      const install = ran((a) => a.includes("hx-chezmoi"))[0]!;
      expect(install[4]).toEndWith("/v2.69.4/chezmoi_2.69.4_darwin_arm64.tar.gz");
      expect(install[5]).toBe("690ab2618e44e7a78b0ba2e541951ce3bde59c1cf9bc2d491850e8700607b9d4");
      expect(install[2]).toContain("shasum -a 256 -c --status");
    } finally { k.cleanup(); }
  });

  test("missing git names the Xcode Command Line Tools instead of guessing a package manager", async () => {
    const { k } = device({ platform: "darwin", arch: "arm64", installed: ["chezmoi"] });
    try {
      await expect(setupEnvironment(k.deps, macos, false, { repo: "octo/dots" })).rejects.toThrow("xcode-select --install");
      expect(k.spawned).toEqual([]);
    } finally { k.cleanup(); }
  });

  test("declared packages install with Homebrew as the user, never sudo, from the shared and macos sections only", async () => {
    const { k, ran } = device({ platform: "darwin", arch: "arm64", installed: ["git", "chezmoi", "brew"], origin: "https://github.com/octo/dots", data });
    try {
      // The fake shell never finds the tools, so the readback still reports them missing.
      await expect(setupEnvironment(k.deps, macos, false, { repo: "octo/dots" })).rejects.toThrow("system packages still missing after installation: fzf");
      expect(ran((a) => a.includes("install"))).toEqual([["brew", "install", "fzf"]]);
      expect(ran((a) => a[0] === "sudo")).toEqual([]);
    } finally { k.cleanup(); }
  });

  test("without Homebrew: says how to get it and what to install by hand", async () => {
    const { k } = device({ platform: "darwin", arch: "arm64", origin: "https://github.com/octo/dots", data });
    try {
      await expect(setupEnvironment(k.deps, macos, false, { repo: "octo/dots" })).rejects.toThrow("Homebrew is not installed: install it from https://brew.sh and rerun, or install these yourself: fzf");
    } finally { k.cleanup(); }
  });
});

describe("public command line", () => {
  test("hx me is local, takes no --json and documents where the repository comes from", async () => {
    const k = makeKit();
    try {
      await expect(publicMain(["me", "status", "--json"], k.deps)).rejects.toThrow("usage: hx me apply|diff|update|status");
      await expect(publicMain(["@desk", "me", "status"], k.deps)).rejects.toThrow("me runs on this device only");
      expect(await publicMain(["help", "me"], k.deps)).toBe(0);
      expect(k.out()).toContain(`--dotfiles, then $HX_DOTFILES_REPO, then environment.repo in ${join(k.home, ".config/hx/config.json")}`);
    } finally { k.cleanup(); }
  });

  test("hx me before setup says how to start", async () => {
    const k = makeKit({ exec: ([cmd]) => cmd === "test" ? { code: 1, stdout: "", stderr: "" } : undefined });
    try {
      await expect(publicMain(["me", "apply"], k.deps)).rejects.toThrow("dotfiles not initialized; run hx init --environment");
    } finally { k.cleanup(); }
  });
});
