// The client side of a procedure that moves a file: `upload` streams `--file` as the request body and resumes from
// the host's stored offset; `download` writes a new `--out` file and keeps it only when size and SHA-256 match.
// The limit is time without progress, never total time.
import { NAME_HEADER, NOT_APPLIED_HEADER, safeFileName, SHA256_HEADER, SIZE_HEADER, type UploadProgress } from "@hx-exec/sdk";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BuiltRequest } from "./args.ts";
import { terminalSafe } from "./format.ts";
import { parseOperations } from "./spec.ts";
import { fetchDirect } from "./tailnet-transport.ts";
import type { Deps, NodeInfo, Operation } from "./types.ts";
import { errorText, transportText, type Outcome, type Target } from "./public/dispatch.ts";

/** A transfer fails after this long without a byte moving or an answer. */
export const TRANSFER_IDLE_MS = 240_000;
/** Attempts in a row that stored nothing new before an upload gives up. */
export const MAX_STALLS = 5;
/** How long a busy host (429) is waited for, and how long a host may stay `checking`. */
const BUSY_WAIT_MS = 2000, MAX_BUSY_WAITS = 150, CHECK_WAIT_MS = 2000, MAX_CHECK_WAITS = 1800;
const CHUNK = 256 * 1024;

function idleSignal(ms: number) {
  const controller = new AbortController();
  const expire = () => controller.abort(new DOMException(`no progress for ${Math.round(ms / 1000)} s`, "TimeoutError"));
  let timer = setTimeout(expire, ms);
  return { signal: controller.signal, touch: () => { clearTimeout(timer); timer = setTimeout(expire, ms); }, stop: () => clearTimeout(timer) };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** One request whose idle timer restarts with every chunk; `stop` once the response body is consumed. */
function request(node: NodeInfo, deps: Deps, route: string, method: string, make?: (touch: () => void) => ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const idle = (deps.idleSignal ?? idleSignal)(TRANSFER_IDLE_MS);
  const signal = AbortSignal.any([deps.signal, idle.signal]);
  const response = Promise.resolve().then(() => fetchDirect(deps, node.baseUrl!, route, { method, headers, signal, ...(make ? { body: make(idle.touch) } : {}) }))
    .then((res) => (idle.touch(), res));
  return { response, signal, touch: idle.touch, stop: idle.stop };
}

/** The file from `start` to `size`, read only as fast as the connection takes it. */
function fileStream(file: FileHandle, start: number, size: number, touch: () => void): ReadableStream<Uint8Array> {
  let position = start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (position >= size) return controller.close();
      const chunk = new Uint8Array(Math.min(CHUNK, size - position));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) return controller.error(new Error("the file became shorter during the upload"));
      position += bytesRead;
      touch();
      controller.enqueue(chunk.subarray(0, bytesRead));
    },
  }, { highWaterMark: 0 });
}

async function sha256(file: FileHandle, size: number, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const chunk = new Uint8Array(CHUNK);
  for (let position = 0; position < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(chunk, 0, Math.min(CHUNK, size - position), position);
    if (!bytesRead) throw new Error("the file became shorter while it was read");
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

const isProgress = (value: unknown): value is UploadProgress => {
  const p = value as UploadProgress | null;
  return !!p && ["receiving", "checking", "done", "failed"].includes(p.state) && Number.isSafeInteger(p.offset) && p.offset >= 0;
};

const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408;
/** Statuses another attempt cannot change. */
const isFinal = (status: number) => isRefusal(status) && status !== 409 && status !== 429 || status === 507;

async function upload({ node, op }: Target, req: BuiltRequest, deps: Deps, file: FileHandle, path: string): Promise<Outcome> {
  const label = `@${node.peer.name}: ${op.module} ${op.action}`;
  const fail = (error: string, status = 0): Outcome => ({ ok: false, status, error: `${label}: ${error}` });
  const { status: statusAction, maxBytes, managed } = op.upload!;
  const before = await file.stat({ bigint: true });
  if (!before.isFile()) return fail("--file must be a regular file; nothing was sent");
  const size = Number(before.size);
  const query = new URLSearchParams(req.query);
  let statusOp: Operation | undefined;
  if (statusAction) {
    statusOp = node.doc && parseOperations(node.doc, false).find((o) => o.module === op.module && o.action === statusAction && o.readOnly && o.method === "GET");
    if (!statusOp) return fail(`the host names "${statusAction}" for upload status but does not serve it; nothing was sent`);
  }
  if (!statusOp && maxBytes !== undefined && size > maxBytes) return fail(`the file is ${size} bytes and this host accepts ${maxBytes}; nothing was sent`);
  const named = op.flags.find((f) => f.filename && f.in === "query");
  if (named && !query.has(named.prop)) query.set(named.prop, basename(path));
  if (managed.includes("size")) query.set("size", String(size));
  if (managed.includes("sha256")) query.set("sha256", await sha256(file, size, deps.signal));
  const given = query.get("id");
  if (statusOp && !given) query.set("id", randomUUID());
  const id = query.get("id");
  const resume = statusOp ? `run the same command with --id ${id} to continue` : "inspect the target before retrying";
  const uncertain = (detail: string, status = 0): Outcome => ({ ok: false, status, uncertain: true,
    error: `${label}: ${statusOp ? "upload not finished" : "outcome uncertain"} (${detail}); ${resume}.` });
  const wait = (ms: number) => (deps.sleep ?? sleep)(ms, deps.signal);

  /** The host's stored state; undefined when it cannot be asked. 404: nothing stored yet. */
  async function progress(): Promise<UploadProgress | undefined> {
    const call = request(node, deps, `${statusOp!.path}?${new URLSearchParams({ id: id! })}`, "GET");
    try {
      const res = await call.response;
      if (res.status === 404) { await res.body?.cancel().catch(() => {}); return { state: "receiving", offset: 0 }; }
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return undefined; }
      const value: unknown = await res.json();
      return isProgress(value) ? value : undefined;
    } catch { return undefined; }
    finally { call.stop(); }
  }

  const finished = async (data: unknown, status: number): Promise<Outcome> => {
    const after = await file.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs) return fail(`${path} changed during the upload; check what the host stored`, status);
    return { ok: true, status, data: data ?? { ok: true } };
  };

  let offset = 0;
  if (given && statusOp) offset = (await progress())?.offset ?? 0;
  let stalls = 0, busy = 0, checks = 0, reached = offset;
  let checking = false;
  let last = "no answer";
  for (;;) {
    if (deps.signal.aborted) return uncertain("stopped");
    if (checking) {
      if (++checks > MAX_CHECK_WAITS) return uncertain("the host is still checking the file");
      await wait(CHECK_WAIT_MS);
      const state = await progress();
      if (!state) { if (++stalls > MAX_STALLS) return uncertain("the host stopped answering while checking the file"); continue; }
      stalls = 0;
      if (state.state === "done") return finished(state.result, 200);
      if (state.state === "failed") return fail(terminalSafe(state.error ?? "the upload failed"));
      if (state.state === "checking") continue;
      // The host lost the check (a restart): send what it is missing.
      checking = false;
      offset = state.offset;
    }
    if (offset > size) return fail(`the host already holds more bytes for id ${id} than this file has; it belongs to different content`);
    if (statusOp) query.set("offset", String(offset));
    else if (managed.includes("offset")) query.set("offset", "0");
    const length = size - offset;
    if (maxBytes !== undefined && length > maxBytes) return fail(`${length} bytes remain and this host accepts ${maxBytes} in a request; nothing more was sent`);
    const call = request(node, deps, `${req.path}?${query}`, op.method, (touch) => fileStream(file, offset, size, touch),
      { accept: "application/json", "content-type": "application/octet-stream", "content-length": String(length) });
    let status = 0;
    try {
      const res = await call.response;
      status = res.status;
      if (res.ok) {
        const text = await res.text();
        const data: unknown = text ? JSON.parse(text) : undefined;
        if (!statusOp) return finished(data, status);
        if (!isProgress(data)) return uncertain("the host's answer is not an upload state", status);
        if (data.state === "done") return finished(data.result, status);
        if (data.state === "failed") return fail(terminalSafe(data.error ?? "the upload failed"), status);
        if (data.state === "checking") { checking = true; continue; }
        offset = data.offset;
        last = "the host did not store the bytes";
      } else {
        last = (await errorText(res)).replaceAll("\n", " ");
        if (status >= 500 && res.headers.get(NOT_APPLIED_HEADER) === "no") return fail(last, status);
        // Without a status action nothing can say how far it got: one attempt.
        if (!statusOp) return isRefusal(status) ? fail(last, status) : uncertain(last, status);
        if (status === 429) {
          if (++busy > MAX_BUSY_WAITS) return uncertain(last, status);
          await wait(BUSY_WAIT_MS);
          continue;
        }
        if (isFinal(status)) return fail(last, status);
        const state = await progress();
        // A conflict the stored offset does not explain is about the content or the id.
        if (status === 409 && (!state || state.offset === offset)) return fail(last, status);
        if (state) offset = state.offset;
      }
    } catch (e) {
      if (deps.signal.aborted) return uncertain("stopped");
      last = transportText(call.signal.aborted ? call.signal.reason : e, node.peer.name, TRANSFER_IDLE_MS);
      if (!statusOp) return uncertain(last, status);
      // Even when the host says done, send again from there: only the upload checks that the id holds this content.
      const state = await progress();
      if (state) offset = state.offset;
    } finally { call.stop(); }
    if (offset > reached) { reached = offset; stalls = 0; }
    else if (!checking) {
      if (++stalls > MAX_STALLS) return uncertain(last, status);
      await wait(1000 * 2 ** (stalls - 1));
    }
  }
}

export const exists = (path: string) => lstat(path).then(() => true, () => false);

/** Give the finished temporary file its name, refusing to replace anything. */
async function publish(temporary: string, destination: string): Promise<void> {
  try { await link(temporary, destination); }
  catch (e) {
    // File systems without hard links.
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  }
}

/** Write bytes already in memory to a new file, whole or not at all. False: the destination exists and was kept. */
export async function saveNewFile(destination: string, bytes: Uint8Array): Promise<boolean> {
  const temporary = join(dirname(destination), `.hx-${randomUUID()}.part`);
  const output = await open(temporary, "wx", 0o600);
  try {
    try {
      await output.writeFile(bytes);
      await output.sync();
    } finally { await output.close(); }
    await publish(temporary, destination);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally { await unlink(temporary).catch(() => {}); }
}

async function download({ node, op }: Target, req: BuiltRequest, deps: Deps): Promise<Outcome> {
  const label = `@${node.peer.name}: ${op.module} ${op.action}`;
  const fail = (error: string, status = 0): Outcome => ({ ok: false, status, error: `${label}: ${error}` });
  const taken = (path: string) => fail(`${path} already exists and was not changed; choose another --out`);
  if (req.file !== undefined && await exists(req.file)) return taken(req.file);
  const call = request(node, deps, req.path + (req.query ? "?" + req.query : ""), op.method);
  let response: Response | undefined;
  let temporary: string | undefined;
  let output: FileHandle | undefined;
  try {
    response = await call.response;
    const { status, headers } = response;
    if (!response.ok) {
      const [error, ...hint] = (await errorText(response)).split("\n");
      return { ok: false, status, error: [`${label}: ${error}`, ...hint].join("\n") };
    }
    const size = Number(headers.get(SIZE_HEADER) ?? NaN);
    const expected = headers.get(SHA256_HEADER)?.toLowerCase();
    if (headers.get("content-type") !== "application/octet-stream" || !Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(expected ?? "")) {
      return fail("the host's answer does not say the file's size and SHA-256; nothing was saved", status);
    }
    let destination = req.file;
    if (destination === undefined) {
      let name: string | undefined;
      try { name = safeFileName(decodeURIComponent(headers.get(NAME_HEADER) ?? "")); } catch { /* badly encoded */ }
      if (!name) return fail("the host names no usable filename; pass --out <path>", status);
      if (await exists(name)) return taken(name);
      destination = name;
    }
    const partial = join(dirname(destination), `.hx-${randomUUID()}.part`);
    output = await open(partial, "wx", 0o600);
    temporary = partial;
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      call.signal.throwIfAborted();
      call.touch();
      bytes += chunk.byteLength;
      if (bytes > size) break;
      hash.update(chunk);
      for (let written = 0; written < chunk.byteLength;) written += (await output.write(chunk, written)).bytesWritten;
    }
    if (bytes !== size) return fail(`received ${bytes < size ? "only " : "more than "}${bytes < size ? bytes : size} of ${size} bytes; nothing was saved`, status);
    const digest = hash.digest("hex");
    if (digest !== expected) return fail("the file's SHA-256 differs from the host's; nothing was saved", status);
    await output.sync();
    await output.close();
    output = undefined;
    try { await publish(temporary, destination); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return taken(destination);
      throw e;
    }
    return { ok: true, status, data: { file: destination, bytes, sha256: digest } };
  } catch (e) {
    const local = (e as NodeJS.ErrnoException).syscall !== undefined && (e as NodeJS.ErrnoException).path !== undefined;
    if (deps.signal.aborted) return fail("stopped; nothing was saved");
    return fail(`${local ? (e as Error).message : transportText(call.signal.aborted ? call.signal.reason : e, node.peer.name, TRANSFER_IDLE_MS)}; nothing was saved`, response?.status ?? 0);
  } finally {
    call.stop();
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
    await output?.close().catch(() => {});
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

export async function transferFile(target: Target, req: BuiltRequest, deps: Deps): Promise<Outcome> {
  const { node, op } = target;
  const label = `@${node.peer.name}: ${op.module} ${op.action}`;
  if (op.download) return download(target, req, deps);
  if (deps.signal.aborted) return { ok: false, status: 0, error: `${label}: stopped before sending; nothing was sent` };
  let file: FileHandle | undefined;
  try {
    // Non-blocking: opening a FIFO must fail the regular-file check, not wait for a writer.
    file = await open(req.file!, constants.O_RDONLY | constants.O_NONBLOCK);
    return await upload(target, req, deps, file, req.file!);
  } catch (e) {
    return { ok: false, status: 0, error: `${label}: ${(e as Error).message}` };
  } finally {
    await file?.close().catch(() => {});
  }
}
