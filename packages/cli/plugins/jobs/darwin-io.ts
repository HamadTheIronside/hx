// The real machine behind jobs on macOS: svc's runner for plutil and launchctl (argv only, bounded output, killed on
// abort), the host user's id, and the launch agent plists of the user's domain. Nothing runs at import.
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JobsDarwinDeps } from "./darwin.ts";
import { realJobsDeps, type RealJobsOptions } from "./io.ts";

export interface RealDarwinJobsOptions extends RealJobsOptions {
  /** The host user's id; default this process's. */
  uid?: number;
  /** Directories of launch agent plists, in precedence order; default the user's, then /Library's. */
  dirs?: string[];
}

/** `*.plist` files of each readable directory, sorted per directory; only absent directories are skipped. */
export async function plistPaths(dirs: string[]): Promise<string[]> {
  const found = await Promise.all(dirs.map(async (dir) =>
    (await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; })).filter((name) => name.endsWith(".plist")).sort().map((name) => join(dir, name))));
  return found.flat();
}

export function realDarwinJobsDeps(options: RealDarwinJobsOptions = {}): JobsDarwinDeps {
  return {
    ...realJobsDeps(options),
    uid: options.uid ?? process.getuid?.() ?? -1,
    plists: () => plistPaths(options.dirs ?? [join(homedir(), "Library", "LaunchAgents"), "/Library/LaunchAgents"]),
  };
}
