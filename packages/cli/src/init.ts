// `hx init`: plan (pure data) -> optionally execute. Idempotent; --dry-run changes nothing.
import { readFile, realpath, lstat, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { generateCompletion } from "./completion-stubs.ts";
import { HxError, MAC_APP_CLI } from "./discovery.ts";
import { HOST_SERVICE, unitText, UNIT_PATH, writeFileCommand } from "./host/service.ts";
import { scanStale, installCommands as installBinCommands, SYSTEM_BIN, userHomes } from "./install.ts";
import type { Deps } from "./types.ts";

export type Family = "debian" | "fedora" | "arch" | "nixos" | "macos" | "other";

export interface Platform {
  family: Family;
  /** os-release fields (Linux). */
  id: string;
  /** Debian/Ubuntu: repo path segment + codename. */
  apt?: { dist: string; codename: string };
  pretty: string;
}

export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return out;
}

export async function detectPlatform(deps: Deps, readOsRelease: () => Promise<string>): Promise<Platform> {
  if (deps.platform === "darwin") return { family: "macos", id: "macos", pretty: "macOS" };
  if (deps.platform !== "linux") throw new HxError(`unsupported OS: ${deps.platform} (hx supports Linux and macOS)`);
  let text = "";
  try {
    text = await readOsRelease();
  } catch {
    /* unknown distro */
  }
  const r = parseOsRelease(text);
  const id = (r.ID ?? "").toLowerCase();
  const like = (r.ID_LIKE ?? "").toLowerCase().split(/\s+/);
  const is = (...names: string[]) => names.some((n) => id === n || like.includes(n));
  const pretty = r.PRETTY_NAME ?? (id || "Linux");
  if (id === "nixos") return { family: "nixos", id, pretty };
  if (is("debian", "ubuntu")) {
    const ubuntuLike = id === "ubuntu" || like.includes("ubuntu");
    const dist = id === "ubuntu" || id === "debian" || id === "raspbian" ? id : ubuntuLike ? "ubuntu" : "debian";
    const codename = (ubuntuLike && id !== "debian" ? r.UBUNTU_CODENAME : undefined) || r.VERSION_CODENAME || "";
    return { family: "debian", id, apt: { dist, codename }, pretty };
  }
  if (id === "fedora") return { family: "fedora", id, pretty };
  if (is("arch")) return { family: "arch", id, pretty };
  return { family: "other", id, pretty };
}

export type Cmd = string[];

export interface Step {
  id: string;
  title: string;
  privileged: boolean;
  /** Shown in the plan and executed in order (sudo is prepended when privileged and not root). */
  commands: Cmd[];
  /** Free text for steps without commands, or extra notes. */
  note?: string;
  /** Read-only check: is this step already satisfied? */
  done: () => Promise<boolean>;
  /** Post-run check when it differs from `done` (the name step before sign-in). */
  verify?: () => Promise<boolean>;
  /** Custom executor replacing `commands` (login, self-install, rc edit). */
  run?: () => Promise<void>;
}

export interface PlanCtx {
  deps: Deps;
  platform: Platform;
  /** Overridable for tests; default reads /etc/os-release. */
  login: (deps: Deps, name?: string) => Promise<void>;
  /** `--name`: device name given on the command line (already validated). */
  name?: string;
  /** Optional follow-up the caller owns; `plan` is its dry-run line. */
  environment?: { enabled: boolean; plan: string; run: () => Promise<number> };
  /** Home directories whose old per-user hx installs are cleaned up (default: all users when root, else the caller's). */
  homes?: () => Promise<string[]>;
  /** Install location (default /usr/local/bin/hx); tests point it into a temp dir. */
  target?: string;
  /** Where the hx-host unit is written (default /etc/systemd/system/hx-host.service); tests point it into a temp dir. */
  unitPath?: string;
  /** Tailscale only: install, daemon, device name and sign-in. No hx install, host service, migration or completion. */
  core?: boolean;
  /** System completion locations; tests use private directories. */
  completionPaths?: Record<CompletionShell, string[]>;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Normalise and validate a device name (a DNS label). Returns undefined when invalid. */
export function normalizeName(raw: string): string | undefined {
  const n = raw.trim().toLowerCase();
  return LABEL.test(n) ? n : undefined;
}

/** A static hostname worth offering as the default: a deliberate label, not ISP/cloud/auto-generated. */
export function deliberateHostname(raw: string): string | undefined {
  const n = normalizeName(raw);
  if (!n) return undefined; // not a single DNS label (dots, underscores, too long, ...)
  if (n === "localhost" || n.startsWith("localhost-")) return undefined;
  if (/^p?[0-9a-f]{16,}/.test(n)) return undefined; // reverse-DNS / hex ids
  if (/^(ip|ec2)-\d+-\d+-\d+-\d+/.test(n) || /^\d+-\d+-\d+-\d+/.test(n)) return undefined; // IP-derived
  return n;
}

async function suggestName(deps: Deps): Promise<string | undefined> {
  const argv = deps.platform === "darwin" ? ["scutil", "--get", "LocalHostName"] : ["hostnamectl", "--static"];
  const res = await deps.exec(argv);
  const fromTool = res.code === 0 ? res.stdout.trim() : "";
  return deliberateHostname(fromTool || deps.hostname());
}

/** Ask on the terminal until the answer is a valid name (or empty with a suggestion). */
export async function askName(deps: Deps, suggestion?: string): Promise<string> {
  for (;;) {
    const answer = (await deps.ask(`Device name${suggestion ? ` [${suggestion}]` : ""}: `)).trim();
    if (!answer && suggestion) return suggestion;
    if (!answer) {
      deps.err("A device name is required.\n");
      continue;
    }
    const n = normalizeName(answer);
    if (n) return n;
    deps.err(`"${answer}" is not a valid name: use 1-63 lowercase letters, digits and hyphens, not starting or ending with a hyphen.\n`);
  }
}

const ok = async (deps: Deps, argv: string[]) => (await deps.exec(argv)).code === 0;

async function hasTailscale(deps: Deps): Promise<boolean> {
  if (await ok(deps, ["tailscale", "version"])) return true;
  return deps.platform === "darwin" && (await ok(deps, [MAC_APP_CLI, "version"]));
}

async function loggedIn(deps: Deps): Promise<boolean> {
  const res = await deps.exec(["tailscale", "status", "--json"]);
  try {
    return JSON.parse(res.stdout).BackendState === "Running";
  } catch {
    return false;
  }
}

async function tailscalePrefsName(deps: Deps): Promise<string> {
  const res = await deps.exec(["tailscale", "debug", "prefs"]);
  try {
    const h = JSON.parse(res.stdout).Hostname;
    return res.code === 0 && typeof h === "string" ? h.trim() : "";
  } catch {
    return "";
  }
}

export function installCommands(p: Platform): { commands: Cmd[]; note?: string } {
  switch (p.family) {
    case "debian": {
      const { dist, codename } = p.apt!;
      if (!codename) return { commands: [["sh", "-c", "curl -fsSL https://tailscale.com/install.sh | sh"]], note: "distro codename unknown; using Tailscale's install script" };
      const base = `https://pkgs.tailscale.com/stable/${dist}/${codename}`;
      return {
        commands: [
          ["sh", "-c", `curl -fsSL ${base}.noarmor.gpg | tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null`],
          ["sh", "-c", `curl -fsSL ${base}.tailscale-keyring.list | tee /etc/apt/sources.list.d/tailscale.list >/dev/null`],
          ["apt-get", "update"],
          ["apt-get", "install", "-y", "tailscale"],
        ],
      };
    }
    case "fedora":
      return {
        commands: [
          ["sh", "-c", "curl -fsSL https://pkgs.tailscale.com/stable/fedora/tailscale.repo -o /etc/yum.repos.d/tailscale.repo"],
          ["dnf", "install", "-y", "tailscale"],
        ],
      };
    case "arch":
      return { commands: [["pacman", "-S", "--needed", "--noconfirm", "tailscale"]] };
    case "macos":
      return {
        commands: [["brew", "install", "tailscale"]],
        note: "Homebrew's standalone tailscaled (supports Tailscale SSH). The Mac App Store app does NOT include Tailscale SSH.",
      };
    case "nixos":
      return { commands: [], note: "NixOS: enable services.tailscale in your configuration; hx cannot install it imperatively." };
    default:
      return { commands: [["sh", "-c", "curl -fsSL https://tailscale.com/install.sh | sh"]], note: "unrecognised distro; using Tailscale's official install script" };
  }
}

/** What the name step knows: the name in force on Tailscale and the one to apply. */
export interface NameState {
  loggedIn: boolean;
  /** Hostname pref currently set on this machine ("" = Tailscale picks one itself). */
  current: string;
  /** Name to apply, once known (`--name` or the answer). */
  chosen?: string;
  suggestion?: string;
}

type CompletionShell = "bash" | "zsh" | "fish";
const COMPLETION_PATHS: Record<CompletionShell, string[]> = {
  bash: ["/usr/share/bash-completion/completions/hx"],
  zsh: ["/usr/share/zsh/site-functions/_hx", "/usr/local/share/zsh/site-functions/_hx"],
  fish: ["/usr/share/fish/vendor_completions.d/hx.fish"],
};

const INSTALL_COMPLETION = `set -eu
[ ! -d "$1" ]
stage=$(mktemp "$1.XXXXXXXX")
trap 'rm -f "$stage"' EXIT
trap 'exit 1' HUP INT TERM
printf %s "$2" > "$stage"
chmod 644 "$stage"
mv -f "$stage" "$1"`;

async function completionSteps(paths: NonNullable<PlanCtx["completionPaths"]>): Promise<Step[]> {
  const steps: Step[] = [];
  for (const [shell, locations] of Object.entries(paths)) {
    for (const path of locations) {
      if (!(await stat(dirname(path)).catch(() => undefined))?.isDirectory()) continue;
      const stub = generateCompletion(shell);
      steps.push({
        id: `completion-${shell}`, title: `Install ${shell} completion (${path})`, privileged: true,
        commands: [["sh", "-c", INSTALL_COMPLETION, "hx-completion", path, stub]],
        done: async () => (await lstat(path).catch(() => undefined))?.isFile() === true
          && (await readFile(path, "utf8").catch(() => undefined)) === stub,
      });
      break;
    }
  }
  return steps;
}

export function buildPlan(ctx: PlanCtx, ns: NameState = { loggedIn: false, current: "", chosen: ctx.name }): Step[] {
  const { deps, platform: p } = ctx;
  const steps: Step[] = [];
  const mac = p.family === "macos";
  const inst = installCommands(p);

  steps.push({
    id: "install-tailscale",
    title: `Install Tailscale (${p.pretty})`,
    privileged: !mac && p.family !== "nixos",
    commands: inst.commands,
    note: inst.note,
    done: () => hasTailscale(deps),
  });

  steps.push({
    id: "enable-daemon",
    title: "Enable tailscaled at boot",
    privileged: true,
    commands: mac ? [["brew", "services", "start", "tailscale"]] : [["systemctl", "enable", "--now", "tailscaled"]],
    note: p.family === "nixos" ? "NixOS: managed by services.tailscale.enable" : undefined,
    done: async () => {
      if (p.family === "nixos") return true;
      if (mac) return (await deps.exec(["brew", "services", "list"])).stdout.split("\n").some((l) => /^tailscale\s+started/.test(l));
      return (await ok(deps, ["systemctl", "is-enabled", "--quiet", "tailscaled"])) && (await ok(deps, ["systemctl", "is-active", "--quiet", "tailscaled"]));
    },
  });

  const nameDone = async () => {
    ns.loggedIn = await loggedIn(deps);
    ns.current = ns.loggedIn ? await tailscalePrefsName(deps) : "";
    return ns.current !== "" && (ctx.name === undefined || ctx.name === ns.current);
  };
  const satisfied = () => ns.current !== "" && (ctx.name === undefined || ctx.name === ns.current);
  const setCmd = (): Cmd => ["tailscale", "set", "--hostname", ns.chosen ?? "<name>"];
  steps.push({
    id: "name",
    get title() {
      const n = ns.chosen ?? (ns.current || undefined);
      return `Name this device${n ? ` (${n})` : ""}`;
    },
    privileged: true,
    get commands(): Cmd[] {
      return ns.loggedIn && !satisfied() ? [setCmd()] : [];
    },
    get note() {
      if (satisfied()) return undefined;
      if (!ns.chosen) return `would ask for a device name${ns.suggestion ? ` [${ns.suggestion}]` : ""} (or pass --name <name>)`;
      return ns.loggedIn ? undefined : `applied when signing in: tailscale up --ssh --hostname ${ns.chosen}`;
    },
    done: nameDone,
    verify: async () => !ns.loggedIn || (await tailscalePrefsName(deps)) === ns.chosen,
    run: async () => {
      if (!ns.loggedIn) return; // the sign-in step applies it
      const argv = deps.isRoot ? setCmd() : ["sudo", ...setCmd()];
      const code = await deps.spawn(argv, { stdin: "inherit" });
      if (code !== 0) throw new HxError(`step failed: ${show(argv)} (exit ${code})`);
    },
  });

  steps.push({
    id: "login",
    title: "Sign in to Tailscale (opens your browser)",
    privileged: true,
    get commands(): Cmd[] {
      return [["tailscale", "up", "--ssh", "--hostname", ns.chosen ?? (ns.current || "<name>")]];
    },
    done: () => loggedIn(deps),
    run: () => ctx.login(deps, ns.chosen),
  });
  if (ctx.core) return steps;

  const target = ctx.target ?? SYSTEM_BIN;
  const homes = ctx.homes ?? (() => userHomes(deps));
  if (p.family === "nixos") {
    steps.push({ id: "install-self", title: `hx binary: managed by NixOS (not installed to ${target})`, privileged: false, commands: [], done: async () => true });
  } else {
    steps.push({
      id: "install-self",
      title: `Install hx to ${target}`,
      privileged: true,
      commands: deps.bundlePath ? [] : installBinCommands(deps.execPath, target, deps.now()),
      note: deps.bundlePath ? "the distribution installer manages the runtime and launcher" : `copy the running binary (${deps.execPath}) unless it already lives there`,
      done: async () => {
        if (deps.bundlePath) return !!deps.launcher &&
          (deps.launcher === target || await realpath(deps.launcher).catch(() => undefined) === await realpath(target).catch(() => null));
        // Satisfied when the installed copy is the running binary (same file or same bytes).
        const [a, b] = [await realpath(deps.execPath).catch(() => ""), await realpath(target).catch(() => "")];
        if (!b) return false;
        if (a === b) return true;
        const [x, y] = await Promise.all([readFile(a).catch(() => null), readFile(b).catch(() => null)]);
        return x !== null && y !== null && x.equals(y);
      },
      run: async () => {
        if (deps.bundlePath) throw new HxError("install hx with the distribution installer before running init");
        if (isRuntime(deps.execPath)) throw new HxError("not running from a compiled hx binary; build one first (bun run build)");
        for (const c of installBinCommands(deps.execPath, target, deps.now())) {
          const argv = deps.isRoot ? c : ["sudo", ...c];
          const code = await deps.spawn(argv, { stdin: "inherit" });
          if (code !== 0) throw new HxError(`step failed: ${show(argv)} (exit ${code})`);
        }
      },
    });
  }

  if (p.family === "nixos" || p.family === "macos") {
    steps.push({ id: "host-service", title: `hx-host service: not installed (${p.family === "nixos" ? "NixOS: its :7710 belongs to the API host" : "systemd only"})`, privileged: false, commands: [], done: async () => true });
  } else {
    const unitPath = ctx.unitPath ?? UNIT_PATH;
    const unit = unitText(SYSTEM_BIN);
    steps.push({
      id: "host-service",
      title: `Run hx host at boot (${HOST_SERVICE}.service)`,
      privileged: true,
      commands: [writeFileCommand(unitPath, unit), ["systemctl", "daemon-reload"], ["systemctl", "enable", HOST_SERVICE], ["systemctl", "restart", HOST_SERVICE]],
      note: "serves this machine's plugins (disk) on its Tailscale address only, to your own devices",
      done: async () => (await readFile(unitPath, "utf8").catch(() => undefined)) === unit && (await ok(deps, ["systemctl", "is-enabled", "--quiet", HOST_SERVICE])) && (await ok(deps, ["systemctl", "is-active", "--quiet", HOST_SERVICE])),
    });
  }

  let reportedMigration = false;
  steps.push({
    id: "migrate",
    title: "Remove older per-user hx installs (~/.local/bin/hx and the PATH line `hx init` added)",
    privileged: false,
    commands: [],
    note: deps.isRoot ? "as root: every user under /home and /root" : "your own home only",
    done: async () => {
      const scan = await scanStale(deps, await homes(), false);
      if (!reportedMigration) for (const line of scan.notes) deps.out(`     ${line}\n`);
      reportedMigration = true;
      return scan.pending === 0;
    },
    run: async () => {
      for (const line of (await scanStale(deps, await homes(), true)).notes) deps.out(`     ${line}\n`);
    },
  });
  return steps;
}

export const isRuntime = (execPath: string) => /^(bun|node)(-\w+)?$/.test(basename(execPath));

const sudoed = (deps: Deps, s: Step, c: Cmd): Cmd => (s.privileged && !deps.isRoot ? ["sudo", ...c] : c);
const show = (c: Cmd) => c.map((a) => (/[\s'"$|;&]/.test(a) ? `'${a}'` : a)).join(" ");

export async function runInit(ctx: PlanCtx, opts: { dryRun: boolean; completionOnly?: boolean }): Promise<number> {
  const { deps } = ctx;
  const ns: NameState = { loggedIn: false, current: "", chosen: ctx.name };
  const completions = ctx.core ? [] : await completionSteps(ctx.completionPaths ?? COMPLETION_PATHS);
  const steps = opts.completionOnly ? completions : [...buildPlan(ctx, ns), ...completions];
  if (opts.completionOnly && !steps.length) {
    deps.out("No system shell completion directories found.\n");
    return 0;
  }
  const state = new Map<string, boolean>();
  for (const s of steps) state.set(s.id, await s.done());
  const pending = steps.filter((s) => !state.get(s.id));
  if (!opts.completionOnly && !state.get("name")) ns.suggestion = ns.chosen ? undefined : await suggestName(deps);
  // Ask (or fail) before anything privileged happens.
  if (!opts.completionOnly && !state.get("name") && !ns.chosen && !opts.dryRun) {
    if (!deps.tty.stdin || !deps.tty.stderr) throw new HxError("no device name: pass --name <name>", 2);
    ns.chosen = await askName(deps, ns.suggestion);
  }

  deps.out(`hx init${opts.dryRun ? " --dry-run (nothing will be changed)" : ""}${opts.completionOnly ? " (completion only)" : ""}: ${ctx.platform.pretty}\n\n`);
  const needSudo = pending.some((s) => s.privileged && (s.commands.length > 0 || s.run)) && !deps.isRoot;
  if (opts.dryRun) {
    if (needSudo) deps.out("  sudo -v    # once, up front, for the privileged steps below\n\n");
    steps.forEach((s, i) => {
      deps.out(`${i + 1}. ${s.title}  [${state.get(s.id) ? "already done, would skip" : "would run"}]\n`);
      if (!s.id.startsWith("completion-")) for (const c of s.commands) deps.out(`     $ ${show(sudoed(deps, s, c))}\n`);
      if (s.note) deps.out(`     ${s.note}\n`);
    });
    if (ctx.environment) deps.out(`${steps.length + 1}. ${ctx.environment.plan}\n`);
    return 0;
  }

  // Passwordless sudo (NOPASSWD) needs no up-front authentication; `sudo -v` can fail there without a TTY.
  if (needSudo && (await deps.exec(["sudo", "-n", "true"])).code !== 0) {
    const code = await deps.spawn(["sudo", "-v"], { stdin: "inherit" });
    if (code !== 0) throw new HxError("sudo authentication failed");
  }
  const results: string[] = [];
  for (const [i, s] of steps.entries()) {
    if (state.get(s.id)) {
      results.push(`ok       ${s.title} (already done)`);
      continue;
    }
    deps.out(`${i + 1}/${steps.length} ${s.title}\n`);
    if (s.note) deps.out(`     ${s.note}\n`);
    if (s.run) await s.run();
    else {
      if (!s.commands.length) throw new HxError(`${s.title}: ${s.note ?? "manual action required"}`);
      for (const c of s.commands) {
        const argv = sudoed(deps, s, c);
        const code = await deps.spawn(argv, { stdin: "inherit" });
        if (code !== 0) throw new HxError(`step failed: ${show(argv)} (exit ${code})`);
      }
    }
    if (!(await (s.verify ?? s.done)())) throw new HxError(`"${s.title}" ran but the check still fails`);
    results.push(`done     ${s.title}`);
  }
  deps.out("\nSummary\n" + results.map((r) => "  " + r).join("\n") + "\n");
  if (opts.completionOnly) return 0;
  deps.out(`\nDevice name: ${ns.chosen ?? ns.current}\n`);
  if (pending.some((s) => s.id === "migrate")) deps.out("\nOpen a new shell (or run `hash -r`) so the old ~/.local/bin/hx is forgotten.\n");
  deps.out("Try: hx nodes\n");
  return ctx.environment?.enabled ? ctx.environment.run() : 0;
}

/** Real login: run `tailscale up --ssh --hostname <name>`, open the first auth URL, wait for it to finish. */
export async function tailscaleLogin(deps: Deps, name?: string): Promise<void> {
  let opened = false;
  const scan = (chunk: string) => {
    deps.err(chunk);
    const m = chunk.match(/https:\/\/login\.tailscale\.com\/\S+/);
    if (m && !opened) {
      opened = true;
      void deps.openUrl(m[0]).catch(() => deps.err(`Could not open a browser; open ${m[0]} manually.\n`));
    }
  };
  const argv = ["tailscale", "up", "--ssh", ...(name ? ["--hostname", name] : [])];
  const code = await deps.spawn(deps.isRoot ? argv : ["sudo", ...argv], { stdin: "inherit", onStdout: scan, onStderr: scan });
  if (code !== 0) throw new HxError(`tailscale up failed (exit ${code})`);
}