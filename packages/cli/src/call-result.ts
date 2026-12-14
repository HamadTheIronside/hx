// Result envelope shared by HTTP calls and SSH fan-out, free of fleet operation handling.
import type { Deps } from "./types.ts";

export type OperationOutcome = "succeeded" | "failed" | "cancelled" | "uncertain" | "partial";

export interface CallResult {
  ok: boolean;
  status: number;
  data?: unknown;
  /** The response body exactly as the server sent it (JSON responses only). */
  raw?: string;
  /** A batch result to print normally, but report as unsuccessful to automation. */
  mutationWarning?: string;
  error?: string;
  image?: { mimeType: string; data: string };
  operationOutcome?: OperationOutcome;
  /** The intended postcondition was observed, not necessarily caused by this invocation. */
  verifiedAfterResponseLoss?: true;
}

/** Stable envelope for selected nodes; keep HTTP status even for partial application outcomes. */
export function nodeResult(r: CallResult) {
  const outcome = r.operationOutcome && { operationOutcome: r.operationOutcome };
  const verified = r.verifiedAfterResponseLoss && { verifiedAfterResponseLoss: true };
  return r.ok && !r.mutationWarning
    ? { ok: true, status: r.status, data: r.data ?? null, ...outcome, ...verified }
    : { ok: false, status: r.status, error: r.mutationWarning ?? r.error ?? "request failed", ...outcome, ...(r.ok ? { data: r.data } : {}) };
}

export function jsonValue(data: unknown, deps: Deps): string {
  return deps.tty.stdout ? JSON.stringify(data, null, 2) : JSON.stringify(data);
}
