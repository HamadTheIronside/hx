// The public host's operator: the account named in the host config's `operator`. Operator-only procedures run
// their commands as that account through `ctx.runOperator`, the same way the fleet host runs its operator work:
// as root the host drops to the account with setpriv; run as the account itself, it runs them directly.
import type { OperatorContext } from "@hx-exec/sdk";
import type { Operator } from "./config-schema.ts";

export interface Account { uid: number; gid: number; home: string }

/** `getent passwd` for one account, or undefined when there is no such account. */
export function lookupAccount(user: string): Account | undefined {
  const found = Bun.spawnSync(["getent", "passwd", user], { stderr: "ignore" });
  const [, , uid, gid, , home] = found.stdout.toString().trim().split(":");
  if (!found.success || !uid || !gid || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || !home) return undefined;
  return { uid: Number(uid), gid: Number(gid), home };
}

/**
 * Check the configured account against the system and this process: it must exist, not be root, have the configured
 * home, and this host must run as root or as that account. Throws a message for the host log otherwise.
 */
export function operatorIdentity(operator: Operator, account: Account | undefined, uid: number | undefined) {
  if (!account) throw new Error(`operator ${operator.user}: no such account`);
  if (account.uid === 0) throw new Error(`operator ${operator.user}: must not be root`);
  if (account.home !== operator.home) throw new Error(`operator ${operator.user}: home is ${account.home}, not ${operator.home}`);
  if (uid !== 0 && uid !== account.uid) throw new Error(`operator ${operator.user}: hx host must run as root or as ${operator.user}`);
  return uid === 0 ? { uid: account.uid, gid: account.gid } : undefined;
}

/** `exec` for {@link OperatorContext}: a minimal environment, the operator's home as working directory, 30 s unless a signal says otherwise. */
export function operatorExec(home: string, identity: { uid: number; gid: number } | undefined): OperatorContext["exec"] {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin", HOME: home, LANG: "C.UTF-8" };
  const argv = (args: string[]) => identity ? ["/usr/bin/setpriv", `--reuid=${identity.uid}`, `--regid=${identity.gid}`, "--init-groups", "--", ...args] : args;
  return async (args, options) => {
    let child;
    try {
      child = Bun.spawn(argv(args), { cwd: home, env: { ...env, ...options?.env }, stdin: options?.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
        stdout: "pipe", stderr: "pipe", signal: options?.signal ?? AbortSignal.timeout(30_000) });
    } catch { return { code: 127, stdout: "", stderr: "" }; }
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
}
