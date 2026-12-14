// Where hx lives (one system-wide copy per machine) and how older per-user installs are cleaned up.
import { constants as fs } from "node:fs";
import { lstat, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Deps } from "./types.ts";

/** The one install location: on every user's PATH, no shell-rc edits. */
export const SYSTEM_BIN = "/usr/local/bin/hx";

export const RC_MARKER = "# added by hx init";
/** The exact lines older `hx init` versions appended (bash/zsh and fish). Nothing else is ever removed from an rc file. */
export const PATH_LINES = [
  `[ -d "$HOME/.local/bin" ] && case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH";; esac ${RC_MARKER}`,
  `fish_add_path $HOME/.local/bin ${RC_MARKER}`,
];

const RC_FILES = [".bashrc", ".bash_profile", ".zshrc", ".config/fish/config.fish"];

/** Commands (run through sudo when not root) that put `source` at `target` atomically. */
export function installCommands(source: string, target: string, now: number): string[][] {
  const tmp = `${target}.new-${now}`;
  return [["mkdir", "-p", dirOf(target)], ["install", "-m", "755", source, tmp], ["mv", "-f", tmp, target]];
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

/** Home directories to clean: every user's when root, otherwise just the caller's. */
export async function userHomes(deps: Deps): Promise<string[]> {
  if (!deps.isRoot) return [deps.homedir];
  const base = deps.platform === "darwin" ? "/Users" : "/home";
  const listed = await readdir(base, { withFileTypes: true }).catch(() => []);
  const homes = [deps.platform === "darwin" ? "/var/root" : "/root", ...listed.filter((e) => e.isDirectory()).map((e) => join(base, e.name))];
  return [...new Set(homes)];
}

/** Drop the marked PATH lines; undefined when the text has none. Every other byte is preserved. */
export function stripPathLines(text: string): string | undefined {
  const lines = text.split("\n");
  const kept = lines.filter((l) => !PATH_LINES.includes(l));
  return kept.length === lines.length ? undefined : kept.join("\n");
}

// Older compiled Linux builds contain this literal. Require an executable ELF as well as a
// bounded size; an unknown candidate is never run or deleted, even during a real init.
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const HX_MARKER = "not running from a compiled hx binary; build one first (bun run build)";
const DIR = fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW;
const SAFE_FILE = fs.O_NOFOLLOW | fs.O_NONBLOCK;
const fdPath = (fd: FileHandle) => `/proc/self/fd/${fd.fd}`;
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

// Pin each ancestor on Linux, so replacing a directory with a symlink mid-scan cannot
// redirect a privileged open or unlink. Every descriptor stays open through its callback.
async function inDirectory<T>(path: string, run: (dir: string, stat: Awaited<ReturnType<FileHandle["stat"]>>) => Promise<T>): Promise<T> {
  const parts = resolve(path).split("/").filter(Boolean);
  async function walk(at: string, index: number): Promise<T> {
    const fd = await open(at, DIR);
    try {
      if (index === parts.length) return await run(fdPath(fd), await fd.stat());
      return await walk(`${fdPath(fd)}/${parts[index]}`, index + 1);
    } finally { await fd.close(); }
  }
  return walk("/", 0);
}

/** Inspect or clean legacy installs. A dry-run opens candidates read-only and performs no writes. */
export async function scanStale(deps: Deps, homes: string[], apply: boolean): Promise<{ pending: number; notes: string[] }> {
  let pending = 0;
  const notes: string[] = [];
  if (deps.platform !== "linux") return { pending, notes: ["skipped legacy files: safe directory-relative cleanup requires Linux"] };
  for (const home of homes) {
    try {
      await inDirectory(home, async (pinnedHome, owner) => {
        const files = [".local/bin/hx", ...RC_FILES];
        if (home === deps.homedir && deps.env.ZDOTDIR) {
          const rel = relative(home, join(deps.env.ZDOTDIR, ".zshrc"));
          if (rel && rel !== ".." && !rel.startsWith("../")) files.push(rel);
          else notes.push("skipped ZDOTDIR outside the user's home");
        }
        for (const file of new Set(files)) {
          const bin = file === ".local/bin/hx";
          const shown = join(home, file);
          try {
            // Do not normalize the /proc/self/fd anchor into an ordinary path.
            const inspect = async (parent: string) => {
              const path = `${parent}/${basename(file)}`;
              const candidate = await lstat(path);
              if (!candidate.isFile() || candidate.uid !== owner.uid || candidate.nlink !== 1) {
                notes.push(`left ${shown}: not a single-link regular file owned by the home owner (symlinks are skipped)`);
                return;
              }
              const limit = bin ? 256 * 1024 * 1024 : 1024 * 1024;
              if (candidate.size > limit || (bin && (candidate.size < 1024 * 1024 || !(candidate.mode & 0o111)))) {
                notes.push(`left ${shown}: ${bin ? "unrecognized hx binary" : "file too large"}`);
                return;
              }
              const fh = await open(path, SAFE_FILE | (apply && !bin ? fs.O_RDWR : fs.O_RDONLY));
              try {
                const current = await fh.stat();
                if (!current.isFile() || current.uid !== owner.uid || current.nlink !== 1 || current.ino !== candidate.ino || current.dev !== candidate.dev || current.size !== candidate.size) {
                  notes.push(`left ${shown}: changed during scan`);
                  return;
                }
                const bytes = Buffer.alloc(current.size);
                for (let offset = 0; offset < bytes.length;) {
                  const { bytesRead } = await fh.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
                  if (!bytesRead) { notes.push(`left ${shown}: changed during scan`); return; }
                  offset += bytesRead;
                }
                const text = bin ? undefined : stripPathLines(bytes.toString("latin1"));
                if (bin ? !bytes.subarray(0, 4).equals(ELF) || !bytes.includes(HX_MARKER) : text === undefined) {
                  if (bin) notes.push(`left ${shown}: unrecognized hx binary`);
                  return;
                }
                const fresh = await lstat(path);
                if (fresh.ino !== current.ino || fresh.dev !== current.dev || fresh.nlink !== 1 || fresh.ctimeMs !== current.ctimeMs || fresh.mtimeMs !== current.mtimeMs) {
                  notes.push(`left ${shown}: changed during scan`);
                  return;
                }
                if (!apply) { pending++; return; }
                if (bin) await unlink(path);
                else {
                  const next = Buffer.from(text!, "latin1");
                  for (let offset = 0; offset < next.length;) {
                    const { bytesWritten } = await fh.write(next, offset, next.length - offset, offset);
                    if (!bytesWritten) throw new Error("short write");
                    offset += bytesWritten;
                  }
                  await fh.truncate(next.length);
                }
                notes.push(bin ? `removed ${shown}` : `removed the "${RC_MARKER}" PATH line from ${shown}`);
              } finally { await fh.close(); }
            };
            const parts = dirname(file) === "." ? [] : dirname(file).split("/");
            // Walk relative to the already pinned home, never to the original pathname.
            const walk = async (parent: string, i: number): Promise<void> => {
              if (i === parts.length) return inspect(parent);
              const dir = await open(`${parent}/${parts[i]}`, DIR);
              try { await walk(fdPath(dir), i + 1); } finally { await dir.close(); }
            };
            await walk(pinnedHome, 0);
          } catch (e) {
            if (!missing(e)) notes.push(`left ${shown}: could not ${apply ? "clean" : "inspect"} safely (${(e as NodeJS.ErrnoException).code ?? "I/O error"})`);
          }
        }
      });
    } catch (e) {
      if (!missing(e)) notes.push(`skipped home ${home}: not safely accessible (${(e as NodeJS.ErrnoException).code ?? "I/O error"})`);
    }
  }
  return { pending, notes };
}
