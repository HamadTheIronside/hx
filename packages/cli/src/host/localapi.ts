// The host's identity port: who am I, and whose is this TCP peer. tailscaled's LocalAPI (unix socket) answers it,
// and this is the only file that reads tailscaled's answers: the gate and the macOS ingress take the normalized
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
