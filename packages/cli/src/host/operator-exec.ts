// The public host's operator: the account named in the host config's `operator`. Operator-only procedures run
// their commands as that account through `ctx.runOperator`, the same way the fleet host runs its operator work:
// as root the host drops to the account with setpriv; run as the account itself, it runs them directly. On macOS
// (a launchd agent of the login, never root) the account comes from Directory Services and must be the host's own.
import type { OperatorContext } from "@hx-exec/sdk";
import type { Operator } from "./config-schema.ts";

export interface Account { uid: number; gid: number; home: string }

/** `dscl . -read /Users/<user>` output (macOS) as an account, or undefined when a field is missing. */
export function parseDscl(text: string): Account | undefined {
  const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(text)?.[1]?.trim();
  const [uid, gid, home] = [field("UniqueID"), field("PrimaryGroupID"), field("NFSHomeDirectory")];
  if (!uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || !home) return undefined;
  return { uid: Number(uid), gid: Number(gid), home };
}

/** `getent passwd` (macOS: Directory Services) for one account, or undefined when there is no such account. */
export function lookupAccount(user: string, platform: string = process.platform): Account | undefined {
  if (platform === "darwin") {
    if (!/^[a-z_][a-z0-9_.-]*$/i.test(user)) return undefined;
    const found = Bun.spawnSync(["/usr/bin/dscl", ".", "-read", `/Users/${user}`, "UniqueID", "PrimaryGroupID", "NFSHomeDirectory"], { stderr: "ignore" });
    return found.success ? parseDscl(found.stdout.toString()) : undefined;
  }
  const found = Bun.spawnSync(["getent", "passwd", user], { stderr: "ignore" });
  const [, , uid, gid, , home] = found.stdout.toString().trim().split(":");
  if (!found.success || !uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || !home) return undefined;
  return { uid: Number(uid), gid: Number(gid), home };
}

/**
 * Check the configured account against the system and this process: it must exist, not be root, have the configured
 * home, and this host must run as root or as that account. Throws a message for the host log otherwise.
 */
export function operatorIdentity(operator: Operator, account: Account | undefined, uid: number | undefined, platform: string = process.platform) {
  if (!account) throw new Error(`operator ${operator.user}: no such account`);
  if (account.uid === 0) throw new Error(`operator ${operator.user}: must not be root`);
  if (account.home !== operator.home) throw new Error(`operator ${operator.user}: home is ${account.home}, not ${operator.home}`);
  // macOS has no setpriv: the agent runs as the operator itself.
  if (platform !== "linux" && uid !== account.uid) throw new Error(`operator ${operator.user}: on macOS hx host must run as ${operator.user}`);
  if (uid !== 0 && uid !== account.uid) throw new Error(`operator ${operator.user}: hx host must run as root or as ${operator.user}`);
  return uid === 0 ? { uid: account.uid, gid: account.gid } : undefined;
}

/**
 * The operator account for a plugin that runs its own processes as it (the secrets store): undefined without an
 * operator, or when this process already is that account, so the plugin then runs them as it always has.
 */
export function operatorAccount(operator: Operator | undefined, lookup = lookupAccount, uid = process.getuid?.(), platform: string = process.platform) {
  if (!operator) return undefined;
  const identity = operatorIdentity(operator, lookup(operator.user, platform), uid, platform);
  return identity && { ...identity, home: operator.home, exec: operatorExec(operator.home, identity) };
}

/** `exec` for {@link OperatorContext}: a minimal environment, the operator's home as working directory (or `cwd`), 30 s unless a signal says otherwise. */
export function operatorExec(home: string, identity: { uid: number; gid: number } | undefined):
  (args: string[], options?: Parameters<OperatorContext["exec"]>[1] & { cwd?: string }) => ReturnType<OperatorContext["exec"]> {
  const env = { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin", HOME: home, LANG: "C.UTF-8" };
  const argv = (args: string[]) => identity ? ["/usr/bin/setpriv", `--reuid=${identity.uid}`, `--regid=${identity.gid}`, "--init-groups", "--", ...args] : args;
  return async (args, options) => {
    let child;
    try {
      child = Bun.spawn(argv(args), { cwd: options?.cwd ?? home, env: { ...env, ...options?.env }, stdin: options?.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
        stdout: "pipe", stderr: "pipe", signal: options?.signal ?? AbortSignal.timeout(30_000) });
    } catch { return { code: 127, stdout: "", stderr: "" }; }
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
}
