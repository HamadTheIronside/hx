// tailscaled's LocalAPI (unix socket): who am I, and whose is this TCP peer. The only place the host
// talks to tailscaled; everything else takes the `LocalApi` interface so tests use a fake.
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
