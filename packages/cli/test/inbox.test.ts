// The inbox plugin on a real folder: the store's rules against a test host, and the commands end to end through the
// real client, listener and identity gate.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_APPLIED_HEADER, testHost, type TestHost } from "@hx-exec/sdk";
import { inboxPlugin, type InboxDeps } from "../plugins/inbox/index.ts";
import { realInboxDeps } from "../plugins/inbox/io.ts";
import { LIMITS } from "../plugins/inbox/schema.ts";
import { folderStore } from "../plugins/inbox/store.ts";
import { createCoreApp } from "../src/host/core.ts";
import { checkProcedures } from "../src/host/define.ts";
import { createGate } from "../src/host/gate.ts";
import { publicMain } from "../src/public.ts";
import { HxError } from "../src/tailnet-inventory.ts";
import { makeKit, tsStatus } from "./helpers.ts";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hx-inbox-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A host over `root`; calling it again on the same root is a restart. */
function inbox(root = folder(), extra: Partial<InboxDeps> = {}) {
  let clock = 1_800_000_000_000;
  const deps: InboxDeps = { store: folderStore(root), now: () => clock++, wait: async () => {}, id: randomUUID, syncBytes: 1 << 20, ...extra };
  const host = testHost(inboxPlugin(deps));
  return { root, host, deps, advance: (ms: number) => void (clock += ms) };
}

type Body = Record<string, ReturnType<typeof JSON.parse>>;
const add = async (host: TestHost, text: string, id: string = randomUUID(), title?: string) =>
  await host.post("/inbox/add", { id, text, ...(title === undefined ? {} : { title }) }) as { status: number; body: Body };
const list = async (host: TestHost, query = "") => (await host.get(`/inbox/list${query}`)).body as { items: Body[]; nextCursor?: string };
const remove = (host: TestHost, id: string) => host.post("/inbox/rm", { id, confirm: true });
const index = (root: string) => JSON.parse(readFileSync(join(root, "inbox.json"), "utf8")) as { revision: number; items: Body[] };
const blobs = (root: string) => readdirSync(join(root, "items")).sort();

async function send(host: TestHost, id: string, bytes: Buffer, options: { offset?: number; part?: Uint8Array; size?: number; sha256?: string; name?: string } = {}) {
  const offset = options.offset ?? 0;
  const query = new URLSearchParams({ id, offset: String(offset), size: String(options.size ?? bytes.length),
    sha256: options.sha256 ?? sha(bytes), name: options.name ?? "data.bin" });
  const response = await host.fetch(new Request(`http://host/inbox/upload?${query}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: options.part ?? bytes.subarray(offset) }));
  return { status: response.status, body: await response.json() as Body, applied: response.headers.get(NOT_APPLIED_HEADER) };
}

test("a new store holds a text as a real file and describes it in the index", async () => {
  const { root, host } = inbox();
  const { status, body } = await add(host, "call the landlord\nbefore Friday");
  expect(status).toBe(200);
  expect(body).toMatchObject({ kind: "text", title: "call the landlord", snippet: "call the landlord before Friday",
    filename: "call the landlord.txt", createdBy: { node: "laptop", login: "owner@example.com" } });
  expect(body.blob).toBeUndefined();
  expect(blobs(root)).toEqual([`call the landlord -- ${body.id.slice(0, 8)}.txt`]);
  expect(readFileSync(join(root, "items", blobs(root)[0]!), "utf8")).toBe("call the landlord\nbefore Friday");
  expect((await host.get(`/inbox/show?id=${body.id.slice(0, 4)}`)).body).toMatchObject({ text: "call the landlord\nbefore Friday" });
});

test("50 parallel adds keep 50 items", async () => {
  const { root, host } = inbox();
  const replies = await Promise.all(Array.from({ length: 50 }, (_, i) => add(host, `note ${i}`)));
  expect(replies.map(r => r.status)).toEqual(Array(50).fill(200));
  expect(index(root).items.length).toBe(50);
  expect(index(root).revision).toBe(50);
  expect(blobs(root).length).toBe(50);
});

test("the same ID and content is one item; other content under it is refused", async () => {
  const { root, host } = inbox();
  const id = randomUUID();
  const [first, again] = await Promise.all([add(host, "once", id), add(host, "once", id.toUpperCase())]);
  expect([first.status, again.status]).toEqual([200, 200]);
  expect(again.body).toEqual(first.body);
  expect(await add(host, "something else", id)).toMatchObject({ status: 409, body: { code: "conflict" } });
  const bytes = Buffer.from("once");
  expect(await send(host, id, bytes)).toMatchObject({ status: 409, body: { code: "conflict" } });

  const file = randomBytes(1000), fileId = randomUUID();
  const one = await send(host, fileId, file);
  const two = await send(host, fileId, file);
  expect(one.body.state).toBe("done");
  expect(two.body).toEqual(one.body);
  expect(await send(host, fileId, randomBytes(1000))).toMatchObject({ status: 409 });
  expect(index(root).items.length).toBe(2);
  expect(blobs(root).length).toBe(2);
});

test("an upload arrives in parts; a wrong offset says where to continue and stores nothing", async () => {
  const { root, host } = inbox();
  const bytes = randomBytes(10_000), id = randomUUID();
  expect((await send(host, id, bytes, { part: bytes.subarray(0, 4000) })).body).toEqual({ state: "receiving", offset: 4000 });
  expect((await host.get(`/inbox/upload-status?id=${id}`)).body).toEqual({ state: "receiving", offset: 4000 });
  for (const offset of [0, 3999, 4001]) {
    expect(await send(host, id, bytes, { offset })).toMatchObject({ status: 409, body: { code: "conflict", offset: 4000 }, applied: "no" });
  }
  expect((await list(host)).items).toEqual([]);
  const done = await send(host, id, bytes, { offset: 4000 });
  expect(done.body).toMatchObject({ state: "done", offset: 10_000, result: { kind: "file", size: 10_000, filename: "data.bin" } });
  expect(readFileSync(join(root, "items", blobs(root)[0]!)).equals(bytes)).toBe(true);
  expect(readdirSync(join(root, ".uploads"))).toEqual([]);
});

test("an upload survives a restart, both half sent and complete but not yet added", async () => {
  const first = inbox();
  const bytes = randomBytes(8000), id = randomUUID();
  await send(first.host, id, bytes, { part: bytes.subarray(0, 3000) });
  const second = inbox(first.root);
  expect((await second.host.get(`/inbox/upload-status?id=${id}`)).body).toEqual({ state: "receiving", offset: 3000 });
  expect((await send(second.host, id, bytes, { offset: 3000 })).body.state).toBe("done");

  // The host stopped after the last byte: the next list finishes the index step.
  const late = randomBytes(500), lateId = randomUUID();
  await send(first.host, lateId, late, { part: late.subarray(0, 499) });
  writeFileSync(join(first.root, ".uploads", `${lateId}.part`), late);
  const third = inbox(first.root);
  expect((await list(third.host)).items.map(i => i.id).sort()).toEqual([id, lateId].sort());

  // It stopped after the file got its name but before the index: the same file is reused, not copied again.
  const orphan = randomBytes(700), orphanId = randomUUID();
  await send(first.host, orphanId, orphan, { part: orphan.subarray(0, 1) });
  writeFileSync(join(first.root, ".uploads", `${orphanId}.part`), orphan);
  writeFileSync(join(first.root, "items", `data -- ${orphanId.slice(0, 8)}.bin`), orphan);
  const fourth = inbox(first.root);
  expect((await fourth.host.get(`/inbox/upload-status?id=${orphanId}`)).body).toMatchObject({ state: "done" });
  expect(blobs(first.root).length).toBe(3);
});

test("a large upload answers checking and finishes behind it", async () => {
  let settled!: () => void;
  const finished = new Promise<void>(resolve => { settled = resolve; });
  const { host } = inbox(folder(), { syncBytes: 10, settled: () => settled() });
  const bytes = randomBytes(100), id = randomUUID();
  expect((await send(host, id, bytes)).body).toEqual({ state: "checking", offset: 100 });
  await finished;
  expect((await host.get(`/inbox/upload-status?id=${id}`)).body).toMatchObject({ state: "done", result: { id } });
});

test("bytes that do not match the announced hash or size are dropped", async () => {
  const { root, host } = inbox();
  const bytes = randomBytes(100), id = randomUUID();
  expect((await send(host, id, bytes, { sha256: sha("other") })).body).toMatchObject({ state: "failed", offset: 0 });
  expect((await send(host, randomUUID(), bytes, { size: 50 })).status).toBe(400);
  expect(index(root).items).toEqual([]);
  expect(blobs(root)).toEqual([]);
  expect(readdirSync(join(root, ".uploads"))).toEqual([]);
  expect((await send(host, id, bytes)).body.state).toBe("done");
});

test("at most four uploads are received at once", async () => {
  const { host } = inbox();
  const open = Array.from({ length: LIMITS.uploads }, () => {
    let finish!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { finish = () => c.close(); } });
    const query = new URLSearchParams({ id: randomUUID(), offset: "0", size: "1", sha256: sha("x") });
    return { finish: () => finish(), reply: host.fetch(new Request(`http://host/inbox/upload?${query}`, { method: "POST", body })) };
  });
  expect(await send(host, randomUUID(), Buffer.from("y"))).toMatchObject({ status: 429, body: { code: "busy" } });
  for (const upload of open) upload.finish();
  await Promise.all(open.map(u => u.reply));
  expect((await send(host, randomUUID(), Buffer.from("y"))).status).toBe(200);
});

test("a corrupt index is refused for reading and writing, and nothing is changed", async () => {
  const { root, host } = inbox();
  const kept = (await add(host, "keep me")).body;
  const good = index(root);
  const file = join(root, "inbox.json");
  const broken = ["{", "[]", JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, extra: 1 }),
    JSON.stringify({ ...good, items: [...good.items, ...good.items] }),
    JSON.stringify({ ...good, items: [{ ...good.items[0], blob: "items/../inbox.json" }] }),
    JSON.stringify({ ...good, items: [{ ...good.items[0], blob: "items/.." }] })];
  for (const text of broken) {
    writeFileSync(file, text);
    for (const reply of [await host.get("/inbox/list"), await host.get(`/inbox/show?id=${kept.id}`), await host.get(`/inbox/get?id=${kept.id}`),
      await add(host, "new"), await remove(host, kept.id), await host.post("/inbox/clear", { all: true, confirm: true })]) {
      expect(reply).toMatchObject({ status: 503, body: { code: "index_invalid" } });
      expect((reply.body as Body).error).toContain(file);
    }
    const upload = await send(host, randomUUID(), Buffer.from("x"));
    expect(upload).toMatchObject({ status: 503, body: { code: "index_invalid" }, applied: "no" });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(blobs(root).length).toBe(1);
    expect(existsSync(join(root, ".uploads"))).toBe(false);
  }
  expect(JSON.parse(readFileSync(join(root, "inbox.previous.json"), "utf8")).items).toEqual([]);
});

test("a lost index is refused, not replaced with an empty one", async () => {
  const { root, host } = inbox();
  await add(host, "keep me");
  unlinkSync(join(root, "inbox.json"));
  for (const reply of [await host.get("/inbox/list"), await add(host, "new")]) {
    expect(reply).toMatchObject({ status: 503, body: { code: "index_invalid" } });
  }
  expect(existsSync(join(root, "inbox.json"))).toBe(false);
  expect(blobs(root).length).toBe(1);

  const other = inbox();
  mkdirSync(join(other.root, "items"));
  expect((await other.host.get("/inbox/list")).status).toBe(503);
});

test("an edit made meanwhile is read again, not overwritten", async () => {
  const root = folder();
  const store = folderStore(root);
  let edits = 1;
  const { host } = inbox(root, { store: { ...store, writeIndex: async (text, version) => {
    if (version !== undefined && edits-- > 0) {
      const current = index(root);
      writeFileSync(join(root, "inbox.json"), JSON.stringify({ ...current, revision: current.revision + 100 }));
    }
    return store.writeIndex(text, version);
  } } });
  expect((await add(host, "a")).status).toBe(200);
  expect(index(root)).toMatchObject({ revision: 101, items: [{ title: "a" }] });
  edits = Infinity;
  expect(await add(host, "b")).toMatchObject({ status: 409, body: { code: "conflict" } });
});

test("a full disk is storage_full and leaves the index and the items alone", async () => {
  const root = folder();
  const store = folderStore(root);
  let full = false;
  const enospc = () => Object.assign(new Error("no space"), { code: "ENOSPC" });
  const { host } = inbox(root, { store: { ...store,
    writeBlob: (blob, bytes) => full ? Promise.reject(enospc()) : store.writeBlob(blob, bytes),
    receive: (id, offset, size, body) => full ? Promise.reject(enospc()) : store.receive(id, offset, size, body) } });
  await add(host, "before");
  const before = readFileSync(join(root, "inbox.json"), "utf8");
  full = true;
  expect(await add(host, "after")).toMatchObject({ status: 507, body: { code: "storage_full" } });
  expect(await send(host, randomUUID(), Buffer.from("x"))).toMatchObject({ status: 507, body: { code: "storage_full" }, applied: "no" });
  expect(readFileSync(join(root, "inbox.json"), "utf8")).toBe(before);
  expect(readdirSync(join(root, ".uploads"))).toEqual([]);
});

test("an upload whose index step fails is kept, recorded once, and finished later", async () => {
  const root = folder();
  const store = folderStore(root);
  let broken = false;
  const { host } = inbox(root, { store: { ...store, writeIndex: (text, version) => broken && version !== undefined
    ? Promise.reject(Object.assign(new Error("io"), { code: "EIO" })) : store.writeIndex(text, version) } });
  await list(host);
  broken = true;
  const id = randomUUID(), bytes = Buffer.alloc(0);
  expect(await send(host, id, bytes)).toMatchObject({ status: 503, body: { code: "store_unavailable" }, applied: "no" });
  expect(host.audit.map(r => r.outcome)).toEqual(["attempted", "failed"]);
  broken = false;
  expect((await host.get(`/inbox/upload-status?id=${id}`)).body).toMatchObject({ state: "done", result: { size: 0 } });
  expect(blobs(root).length).toBe(1);
});

test("an ambiguous or short ID is refused", async () => {
  const { host } = inbox();
  await add(host, "one", "abcd0000-0000-4000-8000-000000000001");
  await add(host, "two", "abcd0000-0000-4000-8000-000000000002");
  expect(await host.get("/inbox/show?id=abcd")).toMatchObject({ status: 409, body: { code: "conflict" } });
  expect(await remove(host, "abcd")).toMatchObject({ status: 409 });
  expect(await host.get("/inbox/show?id=abc")).toMatchObject({ status: 400, body: { code: "bad_request" } });
  expect(await host.get("/inbox/get?id=ffff")).toMatchObject({ status: 404, body: { code: "not_found" } });
  // The short part of the file name was the same: the second took the whole id.
  expect((await list(host)).items.length).toBe(2);
});

test("unsafe filenames and titles stay inside the store and print safely", async () => {
  const { root, host } = inbox();
  const names = ["../../etc/passwd", "..", ".envrc", "a\u0000b\u001b[31m.txt", "con:<>|?*\".pdf", "x".repeat(400) + ".bin", "é".repeat(200), ""];
  for (const name of names) expect((await send(host, randomUUID(), randomBytes(10), { name })).body.state).toBe("done");
  const hostile = (await add(host, "body", randomUUID(), "../..\u001b]0;x\u0007/evil\n" + "t".repeat(500))).body;
  expect([...hostile.title].length).toBeLessThanOrEqual(LIMITS.title);
  for (const item of (await list(host)).items) {
    for (const text of [item.title, item.filename]) expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(item.filename).not.toMatch(/[\\/]|^\./);
    expect(Buffer.byteLength(item.filename)).toBeLessThanOrEqual(204);
  }
  expect(blobs(root).length).toBe(names.length + 1);
  for (const blob of blobs(root)) expect(Buffer.byteLength(blob)).toBeLessThanOrEqual(255);
  expect(readdirSync(root).sort()).toEqual([".uploads", "inbox.json", "inbox.previous.json", "items"]);
});

test("list pages newest first, filters by kind and refuses bad parameters", async () => {
  const { host } = inbox();
  for (let i = 0; i < 5; i++) await add(host, `note ${i}`);
  await send(host, randomUUID(), randomBytes(5), { name: "f.bin" });
  const one = await list(host, "?limit=4");
  const two = await list(host, `?limit=4&before=${one.nextCursor}`);
  expect([...one.items, ...two.items].map(i => i.title)).toEqual(["f.bin", "note 4", "note 3", "note 2", "note 1", "note 0"]);
  expect(two.nextCursor).toBeUndefined();
  expect((await list(host, "?kind=file")).items.map(i => i.title)).toEqual(["f.bin"]);
  expect(await host.get("/inbox/list?before=zzz")).toMatchObject({ status: 400, body: { code: "bad_request" } });
  expect((await host.get("/inbox/list?limit=0")).status).toBe(400);
  expect((await host.get("/inbox/list?kind=other")).status).toBe(400);
});

test("get answers a byte range", async () => {
  const { host } = inbox();
  const id = randomUUID();
  await send(host, id, Buffer.from("0123456789"));
  const part = await host.fetch(new Request(`http://host/inbox/get?id=${id}`, { headers: { range: "bytes=4-" } }));
  expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([206, "bytes 4-9/10", "456789"]);
});

test("rm and clear need confirm, remove the files and are audited without content", async () => {
  const { root, host, advance } = inbox();
  const old = (await add(host, "secret words", randomUUID(), "private title")).body;
  advance(40 * 86_400_000);
  const recent = (await add(host, "recent")).body;
  const half = randomUUID();
  await send(host, half, randomBytes(10), { part: new Uint8Array(3) });
  expect((await host.post("/inbox/rm", { id: old.id })).status).toBe(400);
  expect((await host.post("/inbox/clear", { confirm: true })).status).toBe(400);
  expect((await host.post("/inbox/clear", { all: true, olderThan: "1d", confirm: true })).status).toBe(400);
  expect((await host.post("/inbox/clear", { olderThan: "30d", confirm: true })).body).toEqual({ removed: 1 });
  expect((await list(host)).items.map(i => i.id)).toEqual([recent.id]);
  expect((await remove(host, recent.id)).status).toBe(200);
  expect(await remove(host, recent.id)).toMatchObject({ status: 404 });
  await add(host, "third");
  expect((await host.post("/inbox/clear", { all: true, confirm: true })).body).toEqual({ removed: 1 });
  expect(blobs(root)).toEqual([]);
  expect(readdirSync(join(root, ".uploads"))).toEqual([]);

  const rows = JSON.stringify(host.audit);
  expect(rows).not.toMatch(/secret words|private title|data\.bin/);
  expect(host.audit.filter(r => r.id === recent.id).map(r => [r.procedure, r.outcome])).toEqual([
    ["inbox.add", "attempted"], ["inbox.add", "published"], ["inbox.rm", "attempted"], ["inbox.rm", "published"], ["inbox.rm", "refused"]]);
});

test("nothing changes when the change cannot be audited", async () => {
  const root = folder();
  const host = testHost(inboxPlugin({ store: folderStore(root), now: Date.now, wait: async () => {}, id: randomUUID, syncBytes: 100 }),
    { audit: async () => { throw new Error("no audit"); } });
  expect(await add(host, "x")).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
  expect(await send(host, randomUUID(), Buffer.from("x"))).toMatchObject({ status: 503 });
  expect(blobs(root)).toEqual([]);
  expect(index(root).items).toEqual([]);
});

test("settings name one absolute folder", () => {
  expect(realInboxDeps({ store: { type: "folder", path: "/srv/inbox" } }).store.index).toBe("/srv/inbox/inbox.json");
  for (const bad of [{ store: { type: "s3" } }, { store: { type: "folder", path: "relative" } }, { quota: 1 }]) {
    expect(() => realInboxDeps(bad)).toThrow("expected");
  }
});

// ---- through the client ---------------------------------------------------------------------------

function fleet(stdin = "") {
  const root = folder(), work = folder();
  const app = createCoreApp({ node: "lab", version: "t", onError: (e) => { throw e; },
    procedures: checkProcedures(inboxPlugin({ store: folderStore(root), now: () => 1_700_000_000_000, wait: async () => {}, id: randomUUID, syncBytes: 1 << 20 })) });
  const gate = createGate({ now: () => 0, handle: app, localapi: {
    status: async () => ({ BackendState: "Running", Self: { HostName: "lab", UserID: 1 }, User: { 1: { LoginName: "owner@example.test" } } }),
    whois: async () => ({ status: 200, body: { Node: { Name: "laptop.tail.example." }, UserProfile: { LoginName: "owner@example.test" } } }),
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: app.maxBody, fetch: (request, srv) => gate(request, srv) });
  const kit = makeKit({ status: tsStatus([{ name: "lab", self: true, ip: "100.64.0.1" }]), env: { USER: "casey" },
    exec: (argv) => argv[0] === "logger" ? { code: 0, stdout: "", stderr: "" } : undefined });
  kit.deps.hostUrl = (peer) => `http://${peer.ips[0]}:7710`;
  kit.deps.readStdin = async (max) => { if (Buffer.byteLength(stdin) > max) throw new Error("stdin is larger than this field accepts"); return stdin; };
  kit.deps.fetch = async (url, init) => {
    const target = new URL(url);
    target.host = `127.0.0.1:${server.port}`;
    return fetch(target, { ...init, proxy: undefined } as RequestInit);
  };
  cleanups.push(() => { void server.stop(true); kit.cleanup(); });
  const run = async (...argv: string[]) => {
    const out = kit.out().length, err = kit.err().length;
    const code = await publicMain(argv, kit.deps).catch((e: HxError) => { kit.deps.err(`hx: ${e.message}\n`); return e.code; });
    return { code, out: kit.out().slice(out), err: kit.err().slice(err) };
  };
  return { root, work, run };
}

test("add, list, show, get, rm and clear from the command line", async () => {
  const { root, work, run } = fleet("from a pipe\n");
  const text = await run("inbox", "add", "--title", "Landlord", "call the landlord", "--yes", "--json");
  expect([text.err, text.code]).toEqual(["", 0]);
  const piped = await run("inbox", "add", "-", "--yes", "--json");
  expect([piped.err, piped.code]).toEqual(["", 0]);
  expect(JSON.parse(piped.out)).toMatchObject({ kind: "text", title: "from a pipe", size: 12 });

  const source = join(work, "scan.pdf");
  writeFileSync(source, randomBytes(3000));
  const file = await run("inbox", "add", "--file", source, "--yes", "--json");
  expect([file.err, file.code]).toEqual(["", 0]);
  const item = JSON.parse(file.out);
  expect(item).toMatchObject({ kind: "file", title: "scan.pdf", filename: "scan.pdf", mime: "application/pdf" });

  const listed = await run("inbox", "list");
  expect(listed.code).toBe(0);
  for (const words of ["Landlord", "from a pipe", "scan.pdf", "laptop"]) expect(listed.out).toContain(words);
  expect(listed.out).not.toContain(item.sha256);
  const shown = await run("inbox", "show", "--id", JSON.parse(text.out).id.slice(0, 6));
  expect(shown.out).toContain("call the landlord");
  await run("inbox", "add", "--text=first line\n\u001b]0;owned\u0007second", "--yes", "--id=feed0000-0000-4000-8000-000000000000");
  const lines = (await run("inbox", "show", "--id", "feed")).out;
  expect(lines).toContain("  first line\n  \\u001b]0;owned\\u0007second\n");
  expect(lines).not.toContain("\u001b");
  await run("inbox", "rm", "--id", "feed", "--yes");

  const back = join(work, "back.pdf");
  expect((await run("inbox", "get", "--id", item.id, "--out", back)).code).toBe(0);
  expect(readFileSync(back).equals(readFileSync(source))).toBe(true);
  expect((await run("inbox", "get", "--id", item.id, "--out", back)).code).toBe(1);

  expect((await run("inbox", "rm", "--id", item.id)).err).toContain("--yes");
  expect((await run("inbox", "rm", "--id", item.id, "--yes")).code).toBe(0);
  const cleared = await run("inbox", "clear", "--all", "--yes", "--json");
  expect(JSON.parse(cleared.out)).toEqual({ removed: 2 });
  expect(blobs(root)).toEqual([]);
  expect((await run("inbox", "add", "two", "words", "--yes")).code).toBe(2);
});

test("piped text too long for a text item is sent as a .txt file", async () => {
  const long = "word ".repeat(LIMITS.text / 4);
  const { root, run } = fleet(long);
  const sent = await run("inbox", "add", "-", "--title", "Long one", "--yes", "--json");
  expect([sent.err, sent.code]).toEqual(["", 0]);
  expect(JSON.parse(sent.out)).toMatchObject({ kind: "file", title: "Long one", filename: "text.txt", size: long.length });
  expect(readFileSync(join(root, "items", blobs(root)[0]!), "utf8")).toBe(long);
});

test("a refusal that changed nothing is not reported as uncertain", async () => {
  const { root, work, run } = fleet();
  await run("inbox", "add", "x", "--yes");
  writeFileSync(join(root, "inbox.json"), "{");
  const source = join(work, "f.bin");
  writeFileSync(source, "f");
  for (const argv of [["inbox", "add", "y"], ["inbox", "add", "--file", source]]) {
    const reply = await run(...argv, "--yes");
    expect(reply.code).toBe(1);
    expect(reply.err).toContain("nothing was changed");
    expect(reply.err).not.toContain("uncertain");
    expect(reply.err).not.toContain("not finished");
  }
});
