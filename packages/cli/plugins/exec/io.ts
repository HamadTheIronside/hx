// The real machine behind the exec plugin: the host account's shell started in its own process group (so a time limit
// or a dropped caller ends everything it started), and logger for the syslog record. Self-contained (node: and Bun
// only), and nothing runs until a procedure does.
import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import type { ExecAccount, ExecChild, ExecDeps } from "./index.ts";

const SYSLOG_TIMEOUT_MS = 2_000;

function account(): ExecAccount {
  const info = userInfo();
  // An account whose shell is unset gets sh, as sshd would fail it; nologin shells fail on their own, visibly.
  return { user: info.username, shell: info.shell || "/bin/sh", home: info.homedir };
}

function start(command: string, who: ExecAccount): Promise<ExecChild> {
  const env = { ...process.env, HOME: who.home, USER: who.user, LOGNAME: who.user, SHELL: who.shell };
  const child = spawn(who.shell, ["-c", command], { cwd: who.home, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve =>
    child.once("exit", (code, signal) => resolve({ code, signal })));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => resolve({
      stdout: child.stdout!, stderr: child.stderr!, exited,
      kill(signal) {
        try { process.kill(-child.pid!, signal); } catch { /* the group is gone */ }
      },
    }));
  });
}

async function syslog(record: Record<string, unknown>): Promise<void> {
  const argv = process.platform === "darwin"
    ? ["/usr/bin/logger", "-t", "hx-exec", "--", JSON.stringify(record)]
    : ["logger", "--socket-errors=on", "-t", "hx-exec", "--", JSON.stringify(record)];
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(SYSLOG_TIMEOUT_MS) });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`logger exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
}

export function realExecDeps(): ExecDeps {
  return {
    account,
    spawn: start,
    syslog,
    now: () => Date.now(),
    session: () => crypto.randomUUID(),
    every: (ms, fn) => { const timer = setInterval(fn, ms); return () => clearInterval(timer); },
    after: (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
  };
}
