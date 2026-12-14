// The real network behind the wake module: one UDP broadcast datagram per call through node:dgram. Self-contained
// (node: and Bun only), so the module loads by file path on any light host without host-injected dependencies.
import { createSocket } from "node:dgram";
import type { WakeDeps } from "./index.ts";

/** Upper bound on one send, from opening the socket to closing it. */
export const SEND_TIMEOUT_MS = 2000;

/** Send one datagram with broadcast enabled; the socket is always closed, and a stuck send fails after the timeout. */
export async function sendDatagram(packet: Uint8Array, address: string, port: number, timeoutMs = SEND_TIMEOUT_MS): Promise<void> {
  const socket = createSocket("udp4");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(0, () => {
          socket.setBroadcast(true);
          socket.send(packet, port, address, error => error ? reject(error) : resolve());
        });
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("wake send timed out")), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    socket.removeAllListeners("error");
    socket.on("error", () => {});
    try { socket.close(); } catch { /* already closed */ }
  }
}

export function realWakeDeps(): WakeDeps {
  return { send: (packet, address, port) => sendDatagram(packet, address, port) };
}
