// What a backend is, what both share (unfinished uploads on this host's disk), and the folder backend: `inbox.json`,
// the files under `items/` and `.uploads/`, all in one directory, owner-only. Everything that replaces a file goes
// through a temporary one. node: only.
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

export interface Stored { size: number; sha256: string }

/** A backend failure the plugin may show: never upstream text, never a credential. */
export class StoreError extends Error {
  constructor(readonly status: 409 | 503 | 507, readonly code: "conflict" | "storage_full" | "store_unavailable", message: string,
    /** `uncertain`: the write may have landed, so do not say nothing changed. `retry`: keep the upload, it can be
     * finished later. `expired`: the server dropped it, so it starts again. */
    readonly extra: { uncertain?: boolean; expired?: boolean; retry?: boolean; offset?: number } = {}) { super(message); }
}

export interface Store {
  /** The index file, named in errors so the owner can find it. */
  index: string;
  /** How the owner gets a broken index back. */
  recovery: string;
  /** Create `items/`; false when it was already there, so a missing index there was lost, not never written. */
  createItems(): Promise<boolean>;
  /** The index and a version that changes with it; undefined when there is none. */
  readIndex(): Promise<{ text: string; version: string } | undefined>;
  /** Replace the index if it is still `version` (undefined: still absent); false when someone else changed it. */
  writeIndex(text: string, version: string | undefined): Promise<boolean>;
  /** Store bytes under a new name; false when the name holds something else. The same content is not an error. */
  writeBlob(blob: string, bytes: Uint8Array): Promise<boolean>;
  /** The stored file, or the bytes `start` to `end` inclusive of it, as a body; undefined when it is missing. */
  openBlob(blob: string, range?: { start: number; end: number }): Promise<Blob | ReadableStream<Uint8Array> | undefined>;
  removeBlob(blob: string): Promise<void>;

  /** Ids of unfinished uploads. */
  uploads(): Promise<string[]>;
  readUpload(id: string): Promise<string | undefined>;
  writeUpload(id: string, text: string): Promise<void>;
  /** Bytes received so far. */
  received(id: string): Promise<number>;
  /** Append the body at `offset`, keeping what arrived if it breaks off; `overflow` if it passes `size`. */
  receive(id: string, offset: number, size: number, body: AsyncIterable<Uint8Array> | null): Promise<{ received: number; overflow: boolean }>;
  /**
   * Give a fully received upload the first of `names` (under `items/`) that is free or already holds `file`, and
   * check the stored bytes. `mismatch`: they are not `file`. Undefined: every name holds something else.
   */
  publish(id: string, names: readonly string[], file: Stored): Promise<{ blob: string } | "mismatch" | undefined>;
  dropUpload(id: string): Promise<void>;
}

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
export const missing = (error: unknown) => { if (code(error) === "ENOENT") return undefined; throw error; };

export async function hashFile(path: string): Promise<Stored> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk); size += chunk.length; }
  return { size, sha256: hash.digest("hex") };
}

async function sync(path: string) {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/**
 * Feed a request body to `take` until it ends or `take` says stop. A sender that goes away keeps what it delivered;
 * what `take` throws (a failing disk or server) is an error.
 */
export async function drain(body: AsyncIterable<Uint8Array> | null, take: (piece: Uint8Array) => Promise<boolean>): Promise<void> {
  const chunks = body?.[Symbol.asyncIterator]();
  while (chunks) {
    const next = await chunks.next().catch(() => ({ done: true as const, value: undefined }));
    if (next.done) return;
    if (!await take(next.value)) return void await chunks.return?.();
  }
}

export async function writeAll(handle: FileHandle, piece: Uint8Array, position: number) {
  for (let at = 0; at < piece.length;) at += (await handle.write(piece, at, piece.length - at, position + at)).bytesWritten;
}

/** A durable temporary file beside its destination, removed unless `use` moved it away. */
async function viaTemporary<T>(dir: string, data: string | Uint8Array, use: (temporary: string) => Promise<T>): Promise<T> {
  const temporary = join(dir, `.${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    return await use(temporary);
  } finally { await rm(temporary, { force: true }); }
}

/** The plugin's record of each unfinished upload, one file per id in `dir`, on this host's disk. */
export function uploadRecords(dir: string) {
  const state = (id: string) => join(dir, `${id}.json`);
  return {
    async uploads() {
      const names = await readdir(dir).catch(missing) ?? [];
      return names.filter(name => name.endsWith(".json") && !name.startsWith(".")).map(name => name.slice(0, -5));
    },
    readUpload: (id: string) => readFile(state(id), "utf8").catch(missing),
    async writeUpload(id: string, text: string) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await viaTemporary(dir, text, temporary => rename(temporary, state(id)));
    },
    drop: (id: string) => rm(state(id), { force: true }),
  };
}

export function folderStore(root: string): Store {
  const index = join(root, "inbox.json");
  const uploadsDir = join(root, ".uploads");
  const part = (id: string) => join(uploadsDir, `${id}.part`);
  const records = uploadRecords(uploadsDir);
  const blobPath = (blob: string) => join(root, blob);

  const readIndex = async () => {
    const text = await readFile(index, "utf8").catch(missing);
    return text === undefined ? undefined : { text, version: sha256(text) };
  };

  /** `source` under `blob` without overwriting; a file already there counts when it holds the same bytes. */
  async function place(source: string, blob: string, file: Stored): Promise<boolean> {
    const target = blobPath(blob);
    try {
      try { await link(source, target); }
      catch (error) {
        // File systems without hard links.
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code(error) ?? "")) throw error;
        await copyFile(source, target, constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
      if (!(await lstat(target)).isFile()) return false;
      const there = await hashFile(target);
      return there.size === file.size && there.sha256 === file.sha256;
    }
    await sync(join(root, "items"));
    return true;
  }

  return {
    index,
    recovery: "restore it from inbox.previous.json beside it; for a new, empty store remove the empty items folder",
    uploads: records.uploads,
    readUpload: records.readUpload,
    writeUpload: records.writeUpload,
    async createItems() {
      await mkdir(root, { recursive: true, mode: 0o700 });
      try { await mkdir(join(root, "items"), { mode: 0o700 }); return true; }
      catch (error) { if (code(error) === "EEXIST") return false; throw error; }
    },
    readIndex,
    async writeIndex(text, version) {
      return viaTemporary(root, text, async (temporary) => {
        const current = await readIndex();
        if (current?.version !== version) return false;
        if (current) await viaTemporary(root, current.text, previous => rename(previous, join(root, "inbox.previous.json")));
        await rename(temporary, index);
        await sync(root);
        return true;
      });
    },
    writeBlob: (blob, bytes) => viaTemporary(join(root, "items"), bytes, temporary => place(temporary, blob, { size: bytes.length, sha256: sha256(bytes) })),
    async openBlob(blob, range) {
      const info = await lstat(blobPath(blob)).catch(missing);
      if (!info?.isFile()) return undefined;
      const file = Bun.file(blobPath(blob));
      return range ? file.slice(range.start, range.end + 1) : file;
    },
    removeBlob: (blob) => rm(blobPath(blob), { force: true }),

    received: async (id) => (await stat(part(id)).catch(missing))?.size ?? 0,
    async receive(id, offset, size, body) {
      const handle = await open(part(id), constants.O_WRONLY | constants.O_CREAT, 0o600);
      let received = offset, overflow = false;
      try {
        await handle.truncate(offset);
        await drain(body, async (piece) => {
          if (received + piece.length > size) { overflow = true; return false; }
          await writeAll(handle, piece, received);
          received += piece.length;
          return true;
        });
        await handle.sync();
      } finally { await handle.close(); }
      return { received, overflow };
    },
    async publish(id, names, file) {
      const got = await hashFile(part(id));
      if (got.size !== file.size || got.sha256 !== file.sha256) return "mismatch";
      for (const blob of names) if (await place(part(id), blob, file)) return { blob };
      return undefined;
    },
    async dropUpload(id) {
      await records.drop(id);
      await rm(part(id), { force: true });
    },
  };
}
