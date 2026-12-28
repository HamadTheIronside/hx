// The `forwardTo` setting: this host opens no store. After its own caller check and audit row, it makes one direct
// request to the node that holds the store, which checks the caller and audits again.
import { fetchDirect, peerOrigin } from "../../src/tailnet-transport.ts";
import { selectOperator, tailscaleState } from "../../src/tailnet-inventory.ts";
import type { Deps } from "../../src/types.ts";
import { SecretsProblem, type SecretsStore } from "./store.ts";

const TIMEOUT_MS = 40_000;
const COMMIT = /^(?:[\da-f]{40}|[\da-f]{64})$/;

export function forwardStore(node: string, deps: Deps): SecretsStore {
  async function send<T>(route: string, body?: Record<string, unknown>): Promise<T> {
    let status: number;
    try {
      const signal = AbortSignal.any([deps.signal, deps.timeoutSignal(TIMEOUT_MS)]);
      // Only the exact configured node name, at its own tailnet address; never this node, which would loop.
      const peer = selectOperator((await tailscaleState(deps, signal)).peers, node, p => p);
      const origin = peer && !peer.self ? peerOrigin(peer, deps.hostUrl(peer)) : undefined;
      if (!origin) throw new SecretsProblem(503, `The secrets node @${node} is not reachable`);
      const res = await fetchDirect(deps, origin, route, body
        ? { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : { method: "GET", signal });
      if (res.ok) return await res.json() as T;
      status = res.status;
      await res.body?.cancel();
    } catch (error) {
      if (error instanceof SecretsProblem) throw error;
      throw new SecretsProblem(503, `Secrets request to @${node} failed; run secrets list before retrying a write`);
    }
    throw new SecretsProblem(status, `@${node} rejected the secret operation (HTTP ${status})`);
  }
  return {
    list: alias => send(alias ? `/secrets?${new URLSearchParams({ file: alias })}` : "/secrets"),
    check: () => send("/secrets/check"),
    expiry: days => send(`/secrets/expiry?within=${days}`),
    mutate: async (action, target, value) => {
      const result = await send<{ commit?: unknown }>(`/secrets/${action}`, { target: target.target, confirm: true, ...(action === "set" ? { value } : {}) });
      if (typeof result?.commit !== "string" || !COMMIT.test(result.commit)) throw new SecretsProblem(503, "Publication not verified; run secrets list before retrying");
      return { commit: result.commit };
    },
  };
}
