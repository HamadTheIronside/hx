// File transfer through the core: the real client against a real listener behind the identity gate, with faults
// injected between them. The plugins are small in-memory ones built on the SDK's transfer declarations.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineModule, fail, fileResponse, safeFileName, UPLOAD_PROGRESS_SCHEMA, type Procedure, type UploadProgress } from "@hx-exec/sdk";
import { createCoreApp, MAX_BODY_BYTES, TRANSFER_IDLE_TIMEOUT_SECONDS } from "../src/host/core.ts";
import { checkProcedures, openApiDocument } from "../src/host/define.ts";
import { createGate } from "../src/host/gate.ts";
import { MAX_STALLS } from "../src/file-transfer.ts";
import { publicMain } from "../src/public.ts";
import { HxError } from "../src/tailnet-inventory.ts";
import { createPublicMcpSession, type PublicMcpOptions } from "../src/public/mcp.ts";
import { parseOperations } from "../src/spec.ts";
import { makeKit, tsStatus, type Kit } from "./helpers.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Item { size: number; sha256: string; name: string; chunks: Buffer[]; stored: number; checks: number }
interface Store {
  items: Map<string, Item>;
  /** Callers as procedures saw them. */
  clients: unknown[];
  /** Offsets the upload handler was given. */
  offsets: number[];
  busy: number;
  /** Answer `checking` and report `done` after this many status calls. */
  checking: number;
  download: "ok" | "short" | "altered" | "stall";
  stalled?: () => void;
}

function plugins(store: Store): Procedure[] {
  const state = (item: Item): UploadProgress => item.stored < item.size ? { state: "receiving", offset: item.stored }
    : item.checks > 0 ? { state: "checking", offset: item.stored }
      : sha(Buffer.concat(item.chunks)) !== item.sha256 ? { state: "failed", offset: item.stored, error: "hash differs" }
        : { state: "done", offset: item.stored, result: { id: item.name, size: item.size } };
  const text = { type: "string" };
  const box = defineModule("box", [
    { action: "upload", summary: "Store a file", method: "POST", path: "/box/upload", maxBodyBytes: "none" as const,
      query: { id: text, offset: { type: "integer" }, size: { type: "integer" }, sha256: text, name: text },
      requiredQuery: ["id", "offset", "size", "sha256"], upload: { status: "uploadStatus" },
      hx: { readOnly: false, scope: "actions" }, response: UPLOAD_PROGRESS_SCHEMA,
      handler: async ({ url, request, client }) => {
        store.clients.push(client);
        const q = (name: string) => url.searchParams.get(name)!;
        const offset = Number(q("offset"));
        store.offsets.push(offset);
        if (store.busy > 0) { store.busy--; fail(429, "busy"); }
        let item = store.items.get(q("id"));
        if (item && (item.sha256 !== q("sha256") || item.size !== Number(q("size")))) fail(409, "That id holds different content");
        if (offset !== (item?.stored ?? 0)) fail(409, "Wrong offset");
        item ??= { size: Number(q("size")), sha256: q("sha256"), name: url.searchParams.get("name") ?? "file.bin", chunks: [], stored: 0, checks: 0 };
        store.items.set(q("id"), item);
        const complete = item.stored === item.size;
        for await (const chunk of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
          item.chunks.push(Buffer.from(chunk));
          item.stored += chunk.byteLength;
        }
        if (!complete && item.stored === item.size) item.checks = store.checking;
        return state(item);
      } },
    { action: "uploadStatus", summary: "How far an upload got", method: "GET", path: "/box/upload-status",
      query: { id: text }, requiredQuery: ["id"], hx: { readOnly: true, scope: "read" }, response: UPLOAD_PROGRESS_SCHEMA,
      handler: async ({ url }) => {
        const item = store.items.get(url.searchParams.get("id")!) ?? fail(404, "No such upload");
        const now = state(item);
        if (item.checks > 0) item.checks--;
        return now;
      } },
    { action: "get", summary: "Fetch a file", method: "GET", path: "/box/get", download: true,
      query: { id: text }, requiredQuery: ["id"], hx: { readOnly: true, scope: "read" }, response: {},
      handler: async ({ url }) => {
        const item = store.items.get(url.searchParams.get("id")!) ?? fail(404, "No such file");
        const bytes = Buffer.concat(item.chunks);
        const file = { size: item.size, sha256: item.sha256, name: item.name };
        if (store.download === "altered") bytes[0]! ^= 1;
        if (store.download === "short") return fileResponse(bytes.subarray(0, -1), file);
        if (store.download === "stall") {
          return fileResponse(new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 10)); }, pull() { store.stalled?.(); } }), file);
        }
        return fileResponse(bytes, file);
      } },
  ]);
  const small = defineModule("small", [
    { action: "put", summary: "A small file, in one request", method: "POST", path: "/small/put", maxBodyBytes: 100_000, upload: {},
      query: { size: { type: "integer" } }, hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
      handler: async ({ request }) => ({ bytes: (await request.arrayBuffer()).byteLength }) },
    { action: "note", summary: "Take a note", method: "POST", path: "/small/note", body: { type: "object", properties: { text: { type: "string", "x-hx-stdin": true } }, required: ["text"] },
      hx: { readOnly: false, scope: "actions" }, response: { type: "object" },
      handler: async ({ request, client }) => ({ text: ((await request.json()) as { text: string }).text, client }) },
  ]);
  return [...box, ...small];
}

interface Fixture {
  kit: Kit; store: Store; dir: string; port: number; app: ReturnType<typeof createCoreApp>;
  /** Cut the next upload request after this many bytes; repeated while `cuts` lasts. */
  cuts: number[];
  requests: string[];
  waits: number[];
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

function fixture(): Fixture {
  const store: Store = { items: new Map(), clients: [], offsets: [], busy: 0, checking: 0, download: "ok" };
  const app = createCoreApp({ node: "lab", version: "t", procedures: checkProcedures(plugins(store)), onError: () => {} });
  const gate = createGate({ now: () => 0, handle: app, localapi: {
    status: async () => ({ BackendState: "Running", Self: { HostName: "lab", UserID: 1 }, User: { 1: { LoginName: "Owner@example.test" } } }),
    whois: async () => ({ status: 200, body: { Node: { Name: "laptop.tail.example." }, UserProfile: { LoginName: "Owner@example.test" } } }),
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: app.maxBody, fetch: (request, srv) => gate(request, srv) });
  const dir = mkdtempSync(join(tmpdir(), "hx-files-"));
  const kit = makeKit({ status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }]), env: { USER: "casey" },
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined });
  const fx: Fixture = { kit, store, dir, port: server.port!, app, cuts: [], requests: [], waits: [] };
  kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  kit.deps.sleep = async (ms) => { fx.waits.push(ms); };
  kit.deps.fetch = async (url, init) => {
    const target = new URL(url);
    fx.requests.push(`${init?.method ?? "GET"} ${target.pathname}`);
    target.host = `127.0.0.1:${server.port}`;
    let body = init?.body;
    const cut = target.pathname === "/box/upload" ? fx.cuts.shift() : undefined;
    if (cut !== undefined) {
      // The connection drops part way: the host keeps what arrived, the client sees only a failed request.
      let sent = 0;
      const source = (body as ReadableStream<Uint8Array>).getReader();
      const partial = new ReadableStream<Uint8Array>({ async pull(c) {
        const { value, done } = await source.read();
        if (done || sent >= cut) return c.close();
        const chunk = value.subarray(0, cut - sent);
        sent += chunk.length;
        c.enqueue(chunk);
      } });
      const headers = { ...init!.headers as Record<string, string> };
      delete headers["content-length"];
      await fetch(target, { ...init, headers, body: partial, proxy: undefined } as RequestInit);
      throw Object.assign(new Error("socket connection was closed unexpectedly"), { code: "ConnectionClosed" });
    }
    return fetch(target, { ...init, body, proxy: undefined } as RequestInit);
  };
  cleanups.push(() => { void server.stop(true); kit.cleanup(); rmSync(dir, { recursive: true, force: true }); });
  return fx;
}

function source(fx: Fixture, size: number, name = "data.bin") {
  const bytes = randomBytes(size);
  const path = join(fx.dir, name);
  writeFileSync(path, bytes);
  return { bytes, path };
}
const run = async (fx: Fixture, ...argv: string[]) => {
  const out = fx.kit.out().length, err = fx.kit.err().length;
  // The entry point prints what publicMain throws.
  const code = await publicMain(["@lab", ...argv], fx.kit.deps).catch((e: HxError) => { fx.kit.deps.err(`hx: ${e.message}\n`); return e.code; });
  return { code, out: fx.kit.out().slice(out), err: fx.kit.err().slice(err) };
};
const stored = (fx: Fixture) => Buffer.concat([...fx.store.items.values()][0]!.chunks);

test("a binary file goes up and comes back byte for byte, with the caller's identity", async () => {
  const fx = fixture();
  const file = source(fx, 5 * 1024 * 1024 + 7);
  fx.store.checking = 2;
  const up = await run(fx, "box", "upload", `--file=${file.path}`, "--name=data.bin", "--yes", "--json");
  expect([up.err, up.code]).toEqual(["", 0]);
  expect(JSON.parse(up.out)).toEqual({ id: "data.bin", size: file.bytes.length });
  expect(stored(fx).equals(file.bytes)).toBe(true);
  // Streamed to the handler in pieces, although the body is far over the host's own limit.
  expect([...fx.store.items.values()][0]!.chunks.length).toBeGreaterThan(1);
  expect(fx.store.clients).toEqual([{ node: "laptop", login: "owner@example.test" }]);

  const id = [...fx.store.items.keys()][0]!;
  const out = join(fx.dir, "back.bin");
  const down = await run(fx, "box", "get", `--id=${id}`, `--out=${out}`, "--json");
  expect([down.err, down.code]).toEqual(["", 0]);
  expect(JSON.parse(down.out)).toEqual({ file: out, bytes: file.bytes.length, sha256: sha(file.bytes) });
  expect(readFileSync(out).equals(file.bytes)).toBe(true);
  expect(readdirSync(fx.dir).sort()).toEqual(["back.bin", "data.bin"]);
});

test("an empty file uploads and downloads", async () => {
  const fx = fixture();
  const file = source(fx, 0);
  expect((await run(fx, "box", "upload", `--file=${file.path}`, "--yes")).code).toBe(0);
  const out = join(fx.dir, "empty");
  expect((await run(fx, "box", "get", `--id=${[...fx.store.items.keys()][0]}`, `--out=${out}`)).code).toBe(0);
  expect(readFileSync(out).length).toBe(0);
});

test("an interrupted upload continues from the last stored byte", async () => {
  const fx = fixture();
  const file = source(fx, 3 * 1024 * 1024);
  fx.cuts = [1_000_000, 500_000];
  const up = await run(fx, "box", "upload", `--file=${file.path}`, "--yes");
  expect([up.err, up.code]).toEqual(["", 0]);
  expect(fx.store.offsets).toEqual([0, 1_000_000, 1_500_000]);
  expect(stored(fx).equals(file.bytes)).toBe(true);
});

test("an upload that keeps failing stops, names the id, and a later run with --id finishes it", async () => {
  const fx = fixture();
  const file = source(fx, 2 * 1024 * 1024);
  fx.cuts = [700_000, ...Array<number>(MAX_STALLS + 1).fill(0)];
  const first = await run(fx, "box", "upload", `--file=${file.path}`, "--yes");
  expect(first.code).toBe(1);
  const id = [...fx.store.items.keys()][0]!;
  expect(first.err).toContain(`upload not finished`);
  expect(first.err).toContain(`--id ${id} to continue`);
  expect(fx.waits).toEqual([1000, 2000, 4000, 8000, 16000]);

  fx.cuts = [];
  fx.store.offsets = [];
  const second = await run(fx, "box", "upload", `--file=${file.path}`, `--id=${id}`, "--yes");
  expect([second.err, second.code]).toEqual(["", 0]);
  expect(fx.store.offsets).toEqual([700_000]);
  expect(stored(fx).equals(file.bytes)).toBe(true);

  // The same id and content again is accepted without sending bytes; other content under it is refused.
  fx.store.offsets = [];
  expect((await run(fx, "box", "upload", `--file=${file.path}`, `--id=${id}`, "--yes")).code).toBe(0);
  expect(fx.store.offsets).toEqual([file.bytes.length]);
  const other = source(fx, file.bytes.length, "other.bin");
  const clash = await run(fx, "box", "upload", `--file=${other.path}`, `--id=${id}`, "--yes");
  expect(clash.code).toBe(1);
  expect(clash.err).toContain("That id holds different content (HTTP 409)");
  expect(stored(fx).equals(file.bytes)).toBe(true);
});

test("a lost answer is not taken as success until the upload itself confirms the content", async () => {
  const fx = fixture();
  const first = source(fx, 3000);
  await run(fx, "box", "upload", `--file=${first.path}`, "--yes");
  const id = [...fx.store.items.keys()][0]!;
  // Other content under the same id, and its refusal never arrives: the status action still says done.
  const other = source(fx, 3000, "other.bin");
  fx.cuts = [0];
  const got = await run(fx, "box", "upload", `--file=${other.path}`, `--id=${id}`, "--yes");
  expect(got.code).toBe(1);
  expect(got.err).toContain("That id holds different content (HTTP 409)");
});

test("a busy host is waited for", async () => {
  const fx = fixture();
  fx.store.busy = 3;
  const file = source(fx, 100);
  expect((await run(fx, "box", "upload", `--file=${file.path}`, "--yes")).code).toBe(0);
  expect(fx.waits).toEqual([2000, 2000, 2000]);
});

test("a download never overwrites, and uses the file's own name without --out", async () => {
  const fx = fixture();
  const file = source(fx, 1000);
  await run(fx, "box", "upload", `--file=${file.path}`, "--name=../../sneaky.txt", "--yes");
  const id = [...fx.store.items.keys()][0]!;
  const out = join(fx.dir, "kept");
  writeFileSync(out, "mine");
  fx.requests.length = 0;
  const refused = await run(fx, "box", "get", `--id=${id}`, `--out=${out}`);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("already exists and was not changed");
  expect(fx.requests).not.toContain("GET /box/get");
  expect(readFileSync(out, "utf8")).toBe("mine");

  const cwd = process.cwd();
  process.chdir(fx.dir);
  try {
    expect((await run(fx, "box", "get", `--id=${id}`)).code).toBe(0);
    expect(readFileSync(join(fx.dir, "sneaky.txt")).equals(file.bytes)).toBe(true);
    expect((await run(fx, "box", "get", `--id=${id}`)).code).toBe(1);
  } finally { process.chdir(cwd); }
  expect(readdirSync(fx.dir).sort()).toEqual(["data.bin", "kept", "sneaky.txt"]);
});

test.each([["short", "received only 4999 of 5000 bytes"], ["altered", "SHA-256 differs"]] as const)("a %s download is detected and leaves nothing behind", async (fault, message) => {
  const fx = fixture();
  const file = source(fx, 5000);
  await run(fx, "box", "upload", `--file=${file.path}`, "--yes");
  fx.store.download = fault;
  const got = await run(fx, "box", "get", `--id=${[...fx.store.items.keys()][0]}`, `--out=${join(fx.dir, "partial")}`);
  expect(got.code).toBe(1);
  expect(got.err).toContain(message);
  expect(got.err).toContain("nothing was saved");
  expect(readdirSync(fx.dir)).toEqual(["data.bin"]);
});

test("a download that stops making progress fails and leaves nothing behind", async () => {
  const fx = fixture();
  const file = source(fx, 5000);
  await run(fx, "box", "upload", `--file=${file.path}`, "--yes");
  fx.store.download = "stall";
  const timers: AbortController[] = [];
  fx.kit.deps.idleSignal = () => { const c = new AbortController(); timers.push(c); return { signal: c.signal, touch: () => {}, stop: () => {} }; };
  fx.store.stalled = () => timers.at(-1)!.abort(new DOMException("no progress", "TimeoutError"));
  const got = await run(fx, "box", "get", `--id=${[...fx.store.items.keys()][0]}`, `--out=${join(fx.dir, "partial")}`);
  expect(got.code).toBe(1);
  expect(got.err).toContain("nothing was saved");
  expect(readdirSync(fx.dir)).toEqual(["data.bin"]);
});

test("each plugin keeps its own limit beside one without any", async () => {
  const fx = fixture();
  expect(fx.app.maxBody).toBe(Number.MAX_SAFE_INTEGER);
  expect(fx.app.timeoutFor("POST", "/box/upload")).toBe(TRANSFER_IDLE_TIMEOUT_SECONDS);
  expect(fx.app.timeoutFor("GET", "/box/get")).toBe(TRANSFER_IDLE_TIMEOUT_SECONDS);
  expect(fx.app.timeoutFor("POST", "/small/note")).toBeUndefined();

  const fits = source(fx, 100_000, "fits"), over = source(fx, 100_001, "over");
  const ok = await run(fx, "small", "put", `--file=${fits.path}`, "--yes", "--json");
  expect(JSON.parse(ok.out)).toEqual({ bytes: 100_000 });
  fx.requests.length = 0;
  const refused = await run(fx, "small", "put", `--file=${over.path}`, "--yes");
  expect(refused.err).toContain("the file is 100001 bytes and this host accepts 100000; nothing was sent");
  expect(fx.requests).not.toContain("POST /small/put");

  // The host holds each to its limit whatever the client does, with or without a declared length.
  const send = async (path: string, body: RequestInit["body"], type = "application/octet-stream") =>
    (await fetch(`http://127.0.0.1:${fx.port}${path}`, { method: "POST", body, headers: { "content-type": type }, proxy: undefined } as RequestInit)).status;
  const chunked = (size: number) => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(size)); c.close(); } });
  expect(await send("/small/put", new Uint8Array(100_001))).toBe(413);
  expect(await send("/small/put", chunked(100_001))).toBe(413);
  expect(await send("/small/put", chunked(100_000))).toBe(200);
  expect(await send("/small/note", JSON.stringify({ text: "x".repeat(MAX_BODY_BYTES) }), "application/json")).toBe(413);
});

test("a field given as - reads stdin, and a normal procedure sees who called", async () => {
  const fx = fixture();
  let limit = 0;
  fx.kit.deps.readStdin = async (max) => { limit = max; return "from a pipe\n"; };
  const got = await run(fx, "small", "note", "--text", "-", "--yes", "--json");
  expect(JSON.parse(got.out)).toEqual({ text: "from a pipe\n", client: { node: "laptop", login: "owner@example.test" } });
  expect(limit).toBe(16 * 1024 * 1024);
});

test("MCP offers file transfers only with --allow-files", async () => {
  const fx = fixture();
  const file = source(fx, 2000);
  const session = async (opts: Partial<PublicMcpOptions>) => {
    type Reply = { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[]; isError?: boolean; structuredContent?: unknown };
    const sent: { result: Reply }[] = [];
    const mcp = createPublicMcpSession(fx.kit.deps, (msg) => void sent.push(msg as { result: Reply }), { allowRun: false, login: () => "casey", ...opts });
    let id = 0;
    const call = async (method: string, params: object = {}) => { await mcp.receive(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })); return sent.at(-1)!.result; };
    await call("initialize", { protocolVersion: "2025-06-18" });
    await mcp.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    const { tools } = await call("tools/list");
    return { tools, call };
  };
  const closed = await session({});
  expect(closed.tools.map(t => t.name).filter(n => /^(box|small)_/.test(n)).sort()).toEqual(["box_upload_status", "small_note"]);
  expect((await closed.call("tools/call", { name: "box_upload", arguments: { node: "lab", file: file.path, confirm: true } })).isError).toBe(true);
  expect(fx.store.items.size).toBe(0);

  const open = await session({ allowFiles: true });
  expect(Object.keys(open.tools.find(t => t.name === "box_upload")!.inputSchema.properties).sort()).toEqual(["confirm", "file", "id", "max_bytes", "name", "node"]);
  const up = await open.call("tools/call", { name: "box_upload", arguments: { node: "lab", file: file.path, confirm: true } });
  expect(up.isError).toBeUndefined();
  const out = join(fx.dir, "mcp.bin");
  const down = await open.call("tools/call", { name: "box_get", arguments: { node: "lab", id: [...fx.store.items.keys()][0], out } });
  expect(down.structuredContent).toMatchObject({ file: out, bytes: 2000 });
  expect(existsSync(out)).toBe(true);
});

test("the documents declare raw bodies, and a wrong declaration is refused at load", () => {
  const fx = fixture();
  const procedures = plugins(fx.store);
  const doc = openApiDocument(procedures, "lab");
  expect(doc.paths["/box/upload"]!.post.requestBody.content).toHaveProperty("application/octet-stream");
  expect(doc.paths["/box/upload"]!.post["x-hx"].upload).toEqual({ status: "uploadStatus" });
  expect(doc.paths["/small/put"]!.post["x-hx"].upload).toEqual({ maxBytes: 100_000 });
  expect(doc.paths["/box/get"]!.get.responses["200"].content).toHaveProperty("application/octet-stream");
  const ops = parseOperations(doc);
  expect(ops.find(o => o.id === "box.upload")!.upload).toEqual({ status: "upload-status", managed: ["id", "offset", "size", "sha256"] });
  expect(ops.find(o => o.id === "box.upload")!.flags.map(f => f.name)).toEqual(["id", "name", "file"]);

  const base = procedures.find(p => p.action === "upload")!;
  const bad: [Partial<Procedure>, string][] = [
    [{ method: "GET" }, "upload needs method POST"],
    [{ body: { type: "object" } }, "declares no body"],
    [{ upload: { status: "get_missing" } }, "upload.status must name"],
    [{ query: { id: {} } }, "declares the offset query parameter"],
    [{ download: true }, "cannot be both"],
    [{ hx: { readOnly: false, scope: "actions", confirm: true } }, "cannot require confirm"],
  ];
  for (const [change, message] of bad) expect(() => checkProcedures([...procedures.filter(p => p !== base), { ...base, ...change }])).toThrow(message);
});

test("a filename is reduced to a safe last segment", () => {
  expect(safeFileName("a/b\\c.txt")).toBe("c.txt");
  expect(safeFileName("..")).toBeUndefined();
  expect(safeFileName("x/")).toBeUndefined();
  expect(safeFileName("bad\u0000\u001b\u202ename")).toBe("badname");
  expect(Buffer.byteLength(safeFileName("é".repeat(300))!)).toBe(200);
});
