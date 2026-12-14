// The real machine behind the docker module: HTTP over the Engine's unix socket (Bun fetch with `unix`), no
// redirects, body read within a byte limit, aborted with the call. Self-contained (Bun only), so the module loads by
// file path on any light host.
import type { DockerDeps, EngineCall, EngineReply } from "./index.ts";

/** Read a reply body, failing once it passes `limit` bytes. */
export async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > limit) {
      await body.cancel().catch(() => {});
      throw new Error("Engine reply limit exceeded");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** One Engine API call (API paths are unversioned: the Engine serves its own current version). */
export async function engineFetch(call: EngineCall): Promise<EngineReply> {
  call.signal.throwIfAborted();
  const response = await fetch(`http://docker${call.path}`, { method: call.method, signal: call.signal, redirect: "error", unix: call.socket } as RequestInit);
  return { status: response.status, body: await readBounded(response.body, call.limit) };
}

export interface RealDockerOptions {
  engine?: DockerDeps["engine"];
  deadline?: DockerDeps["deadline"];
  now?: () => number;
}

export function realDockerDeps(options: RealDockerOptions = {}): DockerDeps {
  return {
    engine: options.engine ?? engineFetch,
    deadline: options.deadline ?? ((ms) => AbortSignal.timeout(ms)),
    now: options.now ?? Date.now,
  };
}
