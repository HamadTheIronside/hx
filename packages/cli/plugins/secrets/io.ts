// Real processes and files for the secrets store: git and sops from PATH, the age identity from settings.
// Self-contained (node: and Bun only). Command output on stderr is dropped: it never reaches a log or a reply.
import { chown, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, SecretsSettings, StoreIO } from "./store.ts";

const TIMEOUT_MS = 30_000;

/** Another account that git and sops run as, supplied by the host when it is not that account itself. */
export interface StoreAccount {
  uid: number;
  gid: number;
  home: string;
  /** Runs a command as the account. */
  exec(argv: string[], options: { cwd: string; env: Record<string, string>; stdin?: string; signal: AbortSignal }): Promise<Run>;
}

/** `account` is asked before each use, never when the plugin is built; `own` hands a path to the account. */
export function realStoreIO(settings: SecretsSettings, env: Record<string, string | undefined> = process.env,
  account: () => StoreAccount | undefined = () => undefined, own: (path: string, uid: number, gid: number) => Promise<void> = chown): StoreIO {
  const base: Record<string, string> = {
    PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0",
    ...(env.HOME ? { HOME: env.HOME } : {}), ...(env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: env.SSH_AUTH_SOCK } : {}),
    SOPS_AGE_KEY_FILE: settings.ageKeyFile,
  };
  const run = async (argv: string[], cwd: string, stdin?: string): Promise<Run> => {
    const as = account();
    if (as) {
      // The host's HOME and SSH agent belong to another account. Without a prompt, ssh fails instead of asking.
      const { SSH_AUTH_SOCK: _, ...rest } = base;
      const { code, stdout } = await as.exec(argv, { cwd, ...(stdin === undefined ? {} : { stdin }), signal: AbortSignal.timeout(TIMEOUT_MS),
        env: { ...rest, HOME: as.home, SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" } });
      return { code, stdout };
    }
    let child;
    try {
      child = Bun.spawn(argv, { cwd, env: base, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
        stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch { return { code: 127, stdout: "" }; }
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { code, stdout };
  };
  return {
    git: (args, cwd = settings.repo) => run(["git", ...args], cwd),
    sops: (args, options = {}) => run(["sops", ...args], options.cwd ?? settings.repo, options.stdin),
    async read(path) {
      if (!(await lstat(path)).isFile()) throw new Error("Expected a regular file");
      return readFile(path, "utf8");
    },
    async temp(fn) {
      const dir = await mkdtemp(join(tmpdir(), "hx-secrets-"));
      try {
        const as = account();
        if (as) await own(dir, as.uid, as.gid);
        return await fn(join(dir, "tree"));
      }
      finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}
