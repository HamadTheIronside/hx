// The WebDAV backend, made for Nextcloud: the same `inbox.json` and `items/` in one remote folder. The index is
// replaced only with `If-Match`. A file over 10 MiB goes up with Nextcloud's chunked upload (v2), one chunk at a time
// through this host's disk; other WebDAV servers get one PUT. Redirects are refused, the password is read from its
// file for each request, and no error carries what the server sent. Built-in `fetch`; no WebDAV library.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { drain, missing, sha256, type Store, StoreError, type Stored, hashFile, uploadRecords, writeAll } from "./store.ts";

export interface WebdavOptions {
  /** The folder that holds the inbox. */
  url: string;
  username: string;
  passwordFile: string;
  /** A private directory on this host for unfinished uploads. */
  spool: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  wait?: (ms: number) => Promise<unknown>;
  /** Files over this use chunked upload, in chunks of at least this. */
  chunkBytes?: number;
}

/** Nextcloud takes chunks of 5 MB to 5 GB, at most 10,000 of them. */
const CHUNK_BYTES = 10 * 1024 * 1024;
const MAX_CHUNKS = 10_000;
/** A request that sends or waits for no file fails after this; a file transfer after this long without progress. */
const REQUEST_MS = 60_000, IDLE_MS = 240_000;
/** A little more than the 300 s nginx gives Nextcloud to join the chunks. */
const ASSEMBLY_MS = 330_000;
/** Time for sending `bytes`: the request limit, or slower than 256 KiB/s. */
const sendMs = (bytes: number) => Math.max(IDLE_MS, bytes / 256);
/** Repeats of a request that is safe to repeat, when the server is locked or briefly away. */
const REPEATS = 5;
const pause = (attempt: number) => Math.round(100 * 2 ** attempt * (0.5 + Math.random()));
const TRANSIENT = [423, 502, 503, 504];

/** How one upload is stored remotely: `chunks` are on the server, the next one is being filled on disk. */
interface Transfer { transfer: string; size: number; chunk: number; chunks: number }

/** The server did not answer: a write may or may not have happened. */
class Lost extends StoreError {
  constructor(message = "the inbox server did not answer") { super(503, "store_unavailable", message); }
}

const unavailable = (message: string, uncertain = false) => new StoreError(503, "store_unavailable", message, { uncertain });
const expired = () => new StoreError(409, "conflict", "the unfinished upload expired on the server; send it again", { expired: true, offset: 0 });

export function webdavStore(options: WebdavOptions): Store {
  const { username, passwordFile, spool, chunkBytes = CHUNK_BYTES } = options;
  // Never through an HTTP_PROXY from the environment, which would see the password. Only `false` turns that off.
  const fetcher = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, { ...init, proxy: false } as unknown as RequestInit));
  const wait = options.wait ?? Bun.sleep;
  const base = new URL(options.url.replace(/\/*$/, "/"));
  const nextcloud = /^(.*\/remote\.php\/dav)\/files\/([^/]+)\//.exec(base.pathname);
  const uploadsUrl = nextcloud && new URL(`${nextcloud[1]}/uploads/${nextcloud[2]}/`, base).href;

  const at = (path: string) => new URL(path.split("/").map(encodeURIComponent).join("/"), base).href;
  const index = at("inbox.json");

  async function authorization() {
    let secret: string;
    try {
      if ((await stat(passwordFile)).mode & 0o007) throw unavailable(`the password file ${passwordFile} is readable by every user; remove that access`);
      secret = (await readFile(passwordFile, "utf8")).replace(/\r?\n$/, "");
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw unavailable(`the password file ${passwordFile} cannot be read`);
    }
    if (!secret) throw unavailable(`the password file ${passwordFile} is empty`);
    return "Basic " + Buffer.from(`${username}:${secret}`).toString("base64");
  }

  type Body = NonNullable<RequestInit["body"]>;
  /** `repeat`: the statuses after which the same request is sent again; an unanswered one is, unless this is given. */
  interface Call { headers?: Record<string, string>; body?: () => Body; signal?: AbortSignal; ms?: number; repeat?: number[] }

  /** One request. Answers the statuses in `expected`; every other one is a {@link StoreError}. */
  async function request(method: string, url: string, expected: number[], call: Call = {}): Promise<Response> {
    const headers = { ...call.headers, authorization: await authorization(), "accept-encoding": "identity" };
    for (let attempt = 0; ; attempt++) {
      const again = attempt < REPEATS;
      let response: Response;
      try {
        response = await fetcher(url, { method, headers, redirect: "manual", signal: call.signal ?? AbortSignal.timeout(call.ms ?? REQUEST_MS),
          ...(call.body ? { body: call.body() } : {}) });
      } catch {
        if (!again || call.signal || call.repeat) throw new Lost();
        await wait(pause(attempt));
        continue;
      }
      const { status } = response;
      if (expected.includes(status)) return response;
      await response.body?.cancel().catch(() => {});
      if ((call.repeat ?? TRANSIENT).includes(status) && again) { await wait(pause(attempt)); continue; }
      // Still locked: somebody else is writing it. Nothing of theirs is overwritten.
      if (status === 423) throw new StoreError(409, "conflict", "something else is writing to the inbox; try again", { retry: true });
      if (status === 507) throw new StoreError(507, "storage_full", "the inbox storage is full; nothing was added");
      if (status >= 300 && status < 400) throw unavailable("the inbox server answers with a redirect; set the url to the folder's own address");
      if (status === 401 || status === 403) throw unavailable(`the inbox server refused the account (HTTP ${status})`);
      // A gateway gave up on a server that may still be working.
      if (status === 502 || status === 504) throw new Lost(`the inbox server did not answer in time (HTTP ${status})`);
      throw unavailable(`the inbox server failed (HTTP ${status})`);
    }
  }

  const discard = async (response: Response) => { await response.body?.cancel().catch(() => {}); return response.status; };

  /** A file's bytes as a stream that fails after a time without any. Undefined when there is no such file. */
  async function read(url: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array> | undefined> {
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { timer = setTimeout(() => idle.abort(), IDLE_MS); };
    const disarm = () => clearTimeout(timer);
    arm();
    const response = await request("GET", url, [range ? 206 : 200, 404], { signal: idle.signal,
      ...(range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : {}) }).finally(disarm);
    if (response.status === 404) { await discard(response); return undefined; }
    const reader = (response.body ?? new Response("").body!).getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        arm();
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch { controller.error(new Lost("the inbox server stopped sending the file")); }
        finally { disarm(); }
      },
      cancel: (reason) => reader.cancel(reason),
    });
  }

  /** Whether `blob` holds exactly `file`; undefined when there is nothing under that name. */
  async function holds(blob: string, file: Stored): Promise<boolean | undefined> {
    const body = await read(at(blob));
    if (!body) return undefined;
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) { hash.update(chunk); size += chunk.length; }
    return size === file.size && hash.digest("hex") === file.sha256;
  }

  /** PUT under a free name; false when it holds something else. A lost answer is settled by reading the name. */
  async function create(blob: string, file: Stored, body: () => Body): Promise<boolean> {
    try {
      const status = await discard(await request("PUT", at(blob), [201, 204, 412], { body, ms: sendMs(file.size), headers: { "if-none-match": "*" } }));
      if (status === 412) return await holds(blob, file) === true;
    } catch (error) {
      if (!(error instanceof Lost) || !await holds(blob, file)) throw error;
      return true;
    }
    return true;
  }

  /** Sent once unless `repeat`: after a lost answer a second try could not tell a new folder from an old one. */
  async function mkcol(url: string, headers: Record<string, string> = {}, repeat?: number[]) {
    return discard(await request("MKCOL", url, [201, 405, 409], { headers, repeat: repeat ?? [] }));
  }

  // ---- unfinished uploads ---------------------------------------------------------------------

  const records = uploadRecords(spool);
  const stateFile = (id: string) => join(spool, `${id}.dav`);
  const part = (id: string, n: number) => join(spool, `${id}.${n}.part`);
  const sizeOf = async (path: string) => (await stat(path).catch(missing))?.size ?? 0;
  const folder = (state: Transfer) => `${uploadsUrl}${state.transfer}`;
  const chunked = (state: Transfer) => state.size > state.chunk;

  const load = async (id: string): Promise<Transfer | undefined> => {
    const text = await readFile(stateFile(id), "utf8").catch(missing);
    if (text === undefined) return undefined;
    // Only this file writes it, whole or not at all.
    try { return JSON.parse(text) as Transfer; } catch { return undefined; }
  };
  async function save(id: string, state: Transfer) {
    const temporary = `${stateFile(id)}.tmp`;
    const handle = await open(temporary, "w", 0o600);
    try { await handle.writeFile(JSON.stringify(state)); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, stateFile(id));
  }
  /** Forget the bytes of an upload, here and on the server. */
  async function forget(id: string) {
    const state = await load(id);
    // Nextcloud removes what is left behind after a day anyway.
    if (state && uploadsUrl && chunked(state)) await request("DELETE", folder(state), [204, 404], { repeat: [] }).then(discard, () => {});
    const names = await readdir(spool).catch(missing) ?? [];
    for (const name of names) if (name.startsWith(`${id}.`) && name !== `${id}.json`) await rm(join(spool, name), { force: true });
  }

  /** Send the chunk on disk and start the next one. */
  async function flush(id: string, state: Transfer) {
    const path = part(id, state.chunks);
    const bytes = await sizeOf(path);
    const destination = { destination: at(`.upload-${state.transfer}`) };
    if (state.chunks === 0 && await mkcol(folder(state), destination, TRANSIENT) === 409) throw unavailable("the server does not accept chunked uploads at this address");
    // Chunk names are numbers from 1; they are joined in that order.
    const url = `${folder(state)}/${String(state.chunks + 1).padStart(5, "0")}`;
    const status = await discard(await request("PUT", url, [201, 204, 404, 409],
      { body: () => Bun.file(path), ms: sendMs(bytes), headers: { ...destination, "oc-total-length": String(state.size) } }));
    if (status === 404 || status === 409) throw expired();
    state.chunks++;
    await save(id, state);
    await rm(path, { force: true });
  }

  const received = async (id: string, state: Transfer) => Math.min(state.size, state.chunks * state.chunk + await sizeOf(part(id, state.chunks)));

  /** Join the chunks as `blob`: `taken` when the name holds something else. */
  async function assemble(state: Transfer, blob: string, file: Stored): Promise<"stored" | "taken" | "mismatch"> {
    let status: number;
    try {
      status = await discard(await request("MOVE", `${folder(state)}/.file`, [201, 204, 400, 404, 412], { ms: ASSEMBLY_MS, repeat: [423],
        headers: { destination: at(blob), overwrite: "F", "oc-total-length": String(state.size) } }));
    } catch (error) {
      // nginx gives up before a very large file is joined; the name says whether it is done.
      if (!(error instanceof Lost)) throw error;
      if (await holds(blob, file)) return "stored";
      throw unavailable("the inbox server has not finished joining the file; try again shortly");
    }
    // 400: the chunks do not add up to the announced size.
    if (status === 400) return "mismatch";
    const same = await holds(blob, file);
    if (status === 404) {
      // The chunks are gone: joined by an earlier try, or expired.
      if (same) return "stored";
      if (same === false) return "taken";
      throw expired();
    }
    if (status === 412) return same ? "stored" : "taken";
    if (same) return "stored";
    if (same === undefined) throw unavailable("the joined file is not there; try again shortly");
    // Only what this request just created is removed.
    await discard(await request("DELETE", at(blob), [204, 404]));
    return "mismatch";
  }

  return {
    index,
    recovery: "restore an earlier version of inbox.json on the server; for a new, empty store remove the empty items folder",

    async createItems() {
      let status = await mkcol(at("items"));
      // 409: the inbox folder itself is not there yet.
      if (status === 409) { await mkcol(base.href); status = await mkcol(at("items")); }
      if (status === 409) throw unavailable("the inbox folder cannot be created on the server");
      return status === 201;
    },
    async readIndex() {
      const response = await request("GET", index, [200, 404]);
      if (response.status === 404) { await discard(response); return undefined; }
      const version = response.headers.get("etag");
      // Without a strong ETag a change could overwrite someone else's.
      if (!version || version.startsWith("W/")) { await discard(response); throw unavailable("the inbox server gives no usable ETag for inbox.json"); }
      return { text: await response.text().catch(() => { throw new Lost(); }), version };
    },
    async writeIndex(text, version) {
      try {
        // 412: it changed. 423: another writer holds it. Either way the caller reads again.
        const status = await discard(await request("PUT", index, [201, 204, 412, 423], { body: () => text, repeat: [],
          headers: { "content-type": "application/json", ...(version === undefined ? { "if-none-match": "*" } : { "if-match": version }) } }));
        return status === 201 || status === 204;
      } catch (error) {
        if (!(error instanceof Lost)) throw error;
        const now = await this.readIndex().catch(() => undefined);
        if (now?.text === text) return true;
        throw unavailable("the inbox server did not confirm the change; check the list before repeating it", true);
      }
    },
    writeBlob: (blob, bytes) => create(blob, { size: bytes.length, sha256: sha256(bytes) }, () => bytes as Uint8Array<ArrayBuffer>),
    openBlob: (blob, range) => read(at(blob), range),
    removeBlob: async (blob) => { await discard(await request("DELETE", at(blob), [204, 404])); },

    uploads: records.uploads,
    readUpload: records.readUpload,
    writeUpload: records.writeUpload,
    async received(id) {
      const state = await load(id);
      if (!state) return 0;
      const bytes = await received(id, state);
      // Nextcloud drops the chunks of an upload left alone for a day: then it starts again.
      if (state.chunks && bytes < state.size) {
        const status = await discard(await request("PROPFIND", folder(state), [207, 404], { headers: { depth: "0" } }));
        if (status === 404) { await forget(id); return 0; }
      }
      return bytes;
    },
    async receive(id, offset, size, body) {
      await mkdir(spool, { recursive: true, mode: 0o700 });
      let state = await load(id);
      if (!state || offset === 0) {
        if (state) await forget(id);
        const chunk = uploadsUrl && size > chunkBytes ? Math.max(chunkBytes, Math.ceil(size / MAX_CHUNKS)) : Math.max(size, 1);
        state = { transfer: `hx-${randomUUID()}`, size, chunk, chunks: 0 };
        await save(id, state);
      }
      const openPart = async (n: number) => open(part(id, n), constants.O_WRONLY | constants.O_CREAT, 0o600);
      let total = offset, filled = offset - state.chunks * state.chunk, overflow = false;
      let handle = await openPart(state.chunks);
      try {
        await handle.truncate(filled);
        await drain(body, async (piece) => {
          if (total + piece.length > size) { overflow = true; return false; }
          for (let from = 0; from < piece.length;) {
            // A full chunk goes only when more follows, so the last one is sent while the file is being checked.
            if (filled === state.chunk) {
              await handle.sync();
              await flush(id, state);
              await handle.close();
              handle = await openPart(state.chunks);
              filled = 0;
            }
            const take = piece.subarray(from, from + state.chunk - filled);
            await writeAll(handle, take, filled);
            from += take.length;
            filled += take.length;
            total += take.length;
          }
          return true;
        });
        await handle.sync();
      } finally { await handle.close(); }
      return { received: total, overflow };
    },
    async publish(id, names, file) {
      const state = await load(id);
      if (!state) throw expired();
      if (!chunked(state)) {
        const path = part(id, 0);
        const got = await hashFile(path);
        if (got.size !== file.size || got.sha256 !== file.sha256) return "mismatch";
        for (const blob of names) {
          if (!await create(blob, file, () => Bun.file(path))) continue;
          const same = await holds(blob, file);
          if (same) return { blob };
          throw unavailable("the stored file does not read back as sent; nothing was overwritten");
        }
        return undefined;
      }
      // What is still on disk is the last chunk.
      if (await sizeOf(part(id, state.chunks))) {
        try { await flush(id, state); }
        catch (error) {
          if (!(error instanceof StoreError) || !error.extra.expired) throw error;
          for (const blob of names) if (await holds(blob, file)) return { blob };
          throw error;
        }
      }
      for (const blob of names) {
        const result = await assemble(state, blob, file);
        if (result === "stored") return { blob };
        if (result === "mismatch") return "mismatch";
      }
      return undefined;
    },
    async dropUpload(id) {
      await records.drop(id);
      await forget(id);
    },
  };
}
