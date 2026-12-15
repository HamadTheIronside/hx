// The host's identity port: who am I, and whose is this TCP peer. tailscaled's LocalAPI answers it (the unix socket on
// Linux; on macOS the tailscale CLI, which finds the app's LocalAPI itself), and this is the only file that reads
// tailscaled's answers: the gate and the macOS ingress take the normalized
// `selfIdentity` / `callerIdentity` below, and everything else takes the `LocalApi` interface so tests use a fake.
// A Headscale-coordinated tailscaled answers the same socket, so it needs no change here. Another network (plain
// WireGuard) would implement `LocalApi` from its own peer table; nothing else on the host knows the provider.
export const TAILSCALED_SOCKET = "/var/run/tailscale/tailscaled.sock";

export interface LocalStatus {
  BackendState?: string;
  Self?: { HostName?: string; DNSName?: string; UserID?: number; TailscaleIPs?: string[]; Tags?: string[] | null };
  User?: Record<string, { LoginName?: string }>;
}

export interface Whois {
  Node?: { Name?: string; Tags?: string[] | null };
  UserProfile?: { LoginName?: string };
}

export interface LocalApi {
  /** `undefined` when tailscaled cannot be reached or answers an error. */
  status: () => Promise<LocalStatus | undefined>;
  /** HTTP status of the whois answer (0: tailscaled unreachable) and its body when it was 200. */
  whois: (addr: string) => Promise<{ status: number; body?: Whois }>;
}

export function socketLocalApi(socketPath: string = TAILSCALED_SOCKET, timeoutMs = 2000): LocalApi {
  const get = (path: string) => fetch(`http://local-tailscaled.sock${path}`, { unix: socketPath, signal: AbortSignal.timeout(timeoutMs) });
  return {
    async status() {
      try {
        const res = await get("/localapi/v0/status?peers=false");
        return res.ok ? ((await res.json()) as LocalStatus) : undefined;
      } catch {
        return undefined;
      }
    },
    async whois(addr) {
      try {
        const res = await get(`/localapi/v0/whois?addr=${encodeURIComponent(addr)}`);
        return res.status === 200 ? { status: 200, body: (await res.json()) as Whois } : { status: res.status };
      } catch {
        return { status: 0 };
      }
    },
  };
}

/** One command's outcome; code 127 when the program cannot be started. */
export type CommandRun = (argv: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The same answers through the tailscale CLI (`status --json`, `whois --json`): on macOS the Tailscale app keeps its
 * LocalAPI behind a port and token that only its CLI looks up, and the open-source tailscaled uses another socket.
 * The JSON is the LocalAPI's own. A whois the CLI reports as "peer not found" is 404; any other failure is unreachable.
 */
export function cliLocalApi(tailscale: string, run: CommandRun, timeoutMs = 2000): LocalApi {
  return {
    async status() {
      const r = await run([tailscale, "status", "--json", "--peers=false"], timeoutMs);
      if (r.code !== 0) return undefined;
      try { return JSON.parse(r.stdout) as LocalStatus; } catch { return undefined; }
    },
    async whois(addr) {
      const r = await run([tailscale, "whois", "--json", addr], timeoutMs);
      if (r.code !== 0) return { status: /peer not found|no match/i.test(r.stderr) ? 404 : 0 };
      try { return { status: 200, body: JSON.parse(r.stdout) as Whois }; } catch { return { status: 0 }; }
    },
  };
}

/** The tailscale CLI a macOS host uses: one on PATH or in Homebrew's prefixes (launchd's PATH has neither), else the app's own. */
export function macTailscaleCli(which: (program: string, path: string) => string | null, path = ""): string {
  return which("tailscale", [path, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":")) ?? MAC_APP_CLI;
}

/** The Tailscale app's binary, which acts as the CLI when given arguments. */
export const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** A child process with no shell, a deadline and captured output. */
export const spawnCommand: CommandRun = async (argv, timeoutMs) => {
  let child;
  try { child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" }); }
  catch { return { code: 127, stdout: "", stderr: "" }; }
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
};

/** This platform's LocalAPI: the socket on Linux, the tailscale CLI on macOS. */
export function hostLocalApi(platform: string, env: Readonly<Record<string, string | undefined>>): LocalApi {
  if (platform !== "darwin") return socketLocalApi();
  return cliLocalApi(macTailscaleCli((program, PATH) => Bun.which(program, { PATH }), env.PATH), spawnCommand);
}

/** This node as the gate sees it: connected or not, and the login that owns it (none for a tagged node). */
export interface SelfIdentity { running: boolean; owner?: string }

/** The caller of one connection: its login (lowercase, "" when none) and tags (lowercase). A tagged node has no
 * user, so callers must admit it only by its tags, never by the login its profile shows. */
export interface CallerIdentity { node: boolean; login: string; tags: string[] }

export function selfIdentity(st: LocalStatus | undefined): SelfIdentity {
  const running = st?.BackendState === "Running";
  const owner = running ? ownerLogin(st)?.toLowerCase() : undefined;
  return owner ? { running, owner } : { running };
}

export function callerIdentity(body: Whois): CallerIdentity {
  return {
    node: Boolean(body.Node),
    login: body.UserProfile?.LoginName?.trim().toLowerCase() ?? "",
    tags: (body.Node?.Tags ?? []).map(tag => tag.toLowerCase()),
  };
}

/** The first IPv4 Tailscale address of a running node. */
export function tailscaleIPv4(st: LocalStatus | undefined): string | undefined {
  if (st?.BackendState !== "Running") return undefined;
  return st.Self?.TailscaleIPs?.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
}

/** The login that owns this node (undefined for a tagged node, which has no owner). */
export function ownerLogin(st: LocalStatus | undefined): string | undefined {
  const self = st?.Self;
  if (!self || (self.Tags?.length ?? 0) > 0 || self.UserID === undefined) return undefined;
  return st?.User?.[String(self.UserID)]?.LoginName?.trim() || undefined;
}
