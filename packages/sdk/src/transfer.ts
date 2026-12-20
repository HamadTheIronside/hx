// Moving files through a procedure: raw bytes up (`upload`) and down (`download`). The host, the hx client and a
// plugin agree on the names here.
import type { Schema } from "./index.ts";

/** Download response headers: the whole file's size and SHA-256 (hex), and its name (percent-encoded). */
export const SIZE_HEADER = "x-hx-size";
export const SHA256_HEADER = "x-hx-sha256";
export const NAME_HEADER = "x-hx-name";

/** `no` on a 5xx answer to a write: nothing changed, so the client reports a refusal and not an uncertain outcome. */
export const NOT_APPLIED_HEADER = "x-hx-applied";

/** `receiving`: send the bytes from `offset`. `checking`: all bytes are in, ask again. `done` and `failed` are final. */
export type UploadState = "receiving" | "checking" | "done" | "failed";

/** What a resumable upload and its status action answer. */
export interface UploadProgress {
  state: UploadState;
  /** Bytes stored so far: where the next request starts. */
  offset: number;
  /** With `failed`: what went wrong, safe to show the caller. */
  error?: string;
  /** With `done`: what the client prints. */
  result?: unknown;
}

/** The `response` schema of a resumable upload and its status action. */
export const UPLOAD_PROGRESS_SCHEMA: Schema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["receiving", "checking", "done", "failed"] },
    offset: { type: "integer", minimum: 0 },
    error: { type: "string" },
    result: {},
  },
  required: ["state", "offset"],
};

/** The last path segment without control characters; undefined when nothing safe to create remains. */
export function safeFileName(name: string): string | undefined {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  if (!base || base === "." || base === "..") return undefined;
  // File systems limit a name in bytes, not characters.
  let out = "";
  for (const char of base) {
    if (Buffer.byteLength(out + char) > 200) break;
    out += char;
  }
  return out;
}

/** A `download` procedure's answer. The client keeps the file only when its size and SHA-256 match these. */
export function fileResponse(body: ConstructorParameters<typeof Response>[0], file: { size: number; sha256: string; name?: string }): Response {
  return new Response(body, { headers: {
    "content-type": "application/octet-stream",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-disposition": "attachment",
    [SIZE_HEADER]: String(file.size),
    [SHA256_HEADER]: file.sha256,
    ...(file.name === undefined ? {} : { [NAME_HEADER]: encodeURIComponent(file.name) }),
  } });
}
