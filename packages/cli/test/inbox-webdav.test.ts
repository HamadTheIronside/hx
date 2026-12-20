// The WebDAV backend against an in-process fake of Nextcloud: conditional index writes, chunked uploads and every way
// a write can be left uncertain. No network and no sleeps.
import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOT_APPLIED_HEADER, testHost, type TestHost } from "@hx-exec/sdk";
import { inboxPlugin } from "../plugins/inbox/index.ts";
import { realInboxDeps } from "../plugins/inbox/io.ts";
import { webdavStore } from "../plugins/inbox/webdav.ts";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const BASE = "https://cloud.example.test/remote.php/dav/files/hx-inbox/HX%20Share/";
const ROOT = "/remote.php/dav/files/hx-inbox/HX Share";
const UPLOADS = "/remote.php/dav/uploads/hx-inbox/";
const AUTH = "Basic " + Buffer.from("hx-inbox:app-password").toString("base64");

interface Sent { method: string; path: string; headers: Headers }
/** Answer instead of the server, or `apply` first and then fail. Returning undefined lets the request through. */
type Hook = (sent: Sent, apply: () => Promise<Response>) => Response | Promise<Response> | undefined;

function nextcloud() {
  const files = new Map<string, Buffer>();
  const folders = new Set<string>([ROOT]);
  const sent: Sent[] = [];
  const hooks: Hook[] = [];
  const etag = (bytes: Buffer) => `"${sha(bytes).slice(0, 16)}"`;
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/"));
  const exists = (path: string) => folders.has(path) || path + "/" === UPLOADS;

  async function serve({ method, path, headers }: Sent, body: Buffer): Promise<Response> {
    const answer = (status: number, extra: Record<string, string> = {}, data: Buffer | null = null) => new Response(data, { status, headers: extra });
    const file = files.get(path);
    if (headers.get("authorization") !== AUTH) return answer(401);
    if (method === "GET") {
      if (!file) return answer(404);
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get("range") ?? "");
      return range ? answer(206, { etag: etag(file) }, file.subarray(Number(range[1]), Number(range[2]) + 1)) : answer(200, { etag: etag(file) }, file);
    }
    if (method === "PUT") {
      if (!folders.has(parent(path))) return answer(409);
      const match = headers.get("if-match");
      if (headers.get("if-none-match") === "*" && file) return answer(412);
      if (match !== null && (!file || etag(file) !== match)) return answer(412);
      files.set(path, body);
      return answer(file ? 204 : 201, { etag: etag(body) });
    }
    if (method === "MKCOL") {
      if (folders.has(path)) return answer(405);
      if (!exists(parent(path)) && path !== ROOT) return answer(409);
      folders.add(path);
      return answer(201);
    }
    if (method === "PROPFIND") return answer(folders.has(path) ? 207 : 404);
    if (method === "DELETE") {
      const found = files.delete(path) || folders.delete(path);
      for (const name of files.keys()) if (name.startsWith(path + "/")) files.delete(name);
      return answer(found ? 204 : 404);
    }
    if (method === "MOVE") {
      const folder = parent(path);
      if (!folders.has(folder)) return answer(404);
      const target = decodeURIComponent(new URL(headers.get("destination")!).pathname);
      if (headers.get("overwrite") === "F" && files.has(target)) return answer(412);
      const names = [...files.keys()].filter(name => parent(name) === folder).sort();
      const joined = Buffer.concat(names.map(name => files.get(name)!));
      if (joined.length !== Number(headers.get("oc-total-length"))) return answer(400);
      files.set(target, joined);
      folders.delete(folder);
      for (const name of names) files.delete(name);
      return answer(201);
    }
    return answer(405);
  }

  const fetch = async (url: string, init: RequestInit) => {
    const one = { method: init.method!, path: decodeURIComponent(new URL(url).pathname).replace(/\/$/, ""), headers: new Headers(init.headers) };
    expect(init.redirect).toBe("manual");
    expect(url.startsWith("https://cloud.example.test/")).toBe(true);
    sent.push(one);
    const body = Buffer.from(await new Response(init.body ?? null).arrayBuffer());
    const apply = () => serve(one, body);
    for (const hook of hooks) {
      const instead = hook(one, apply);
      if (instead) return instead;
    }
    return apply();
  };

  const names = (folder = `${ROOT}/items`) => [...files.keys()].filter(name => parent(name) === folder).map(name => name.slice(folder.length + 1)).sort();
  const index = () => JSON.parse(files.get(`${ROOT}/inbox.json`)!.toString()) as { revision: number; items: { id: string; title: string }[] };
  /** Change the index as another writer would. */
  const touch = () => files.set(`${ROOT}/inbox.json`, Buffer.from(JSON.stringify({ ...index(), revision: index().revision + 100 })));
  return { files, folders, sent, hooks, fetch, names, index, touch };
}

/** Fire `answer` for the next `times` requests that `match`. */
function on(server: ReturnType<typeof nextcloud>, match: (sent: Sent) => boolean, answer: (apply: () => Promise<Response>) => Response | Promise<Response>, times = 1) {
  let left = times;
  server.hooks.push((sent, apply) => left > 0 && match(sent) ? (left--, answer(apply)) : undefined);
}
const indexPut = (s: Sent) => s.method === "PUT" && s.path.endsWith("/inbox.json") && s.headers.has("if-match");
const chunkPut = (s: Sent) => s.method === "PUT" && s.path.startsWith(UPLOADS);
const move = (s: Sent) => s.method === "MOVE";
const status = (code: number, headers: Record<string, string> = {}) => () => new Response(null, { status: code, headers });
const timeout = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
/** The server does the work and the answer never arrives. */
const lostAfter = (apply: () => Promise<Response>) => apply().then(timeout);

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hx-inbox-dav-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function inbox(server = nextcloud(), dir = folder()) {
  const passwordFile = join(dir, "password");
  writeFileSync(passwordFile, "app-password\n", { mode: 0o600 });
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);
  const spool = join(dir, "spool");
  const store = webdavStore({ url: BASE, username: "hx-inbox", passwordFile, spool, fetch: server.fetch, wait, chunkBytes: 1000 });
  let clock = 1_800_000_000_000;
  const host = testHost(inboxPlugin({ store, now: () => clock++, wait, id: randomUUID, syncBytes: 1 << 20 }));
  return { server, dir, spool, passwordFile, waits, host };
}

type Body = Record<string, ReturnType<typeof JSON.parse>>;
async function reply(response: Response) {
  return { status: response.status, body: await response.json() as Body, applied: response.headers.get(NOT_APPLIED_HEADER) };
}
const add = (host: TestHost, text: string, id: string = randomUUID()) =>
  host.fetch(new Request("http://host/inbox/add", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, text }) })).then(reply);
function send(host: TestHost, id: string, bytes: Buffer, options: { offset?: number; part?: Uint8Array; sha256?: string } = {}) {
  const offset = options.offset ?? 0;
  const query = new URLSearchParams({ id, offset: String(offset), size: String(bytes.length), sha256: options.sha256 ?? sha(bytes), name: "data.bin" });
  return host.fetch(new Request(`http://host/inbox/upload?${query}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: options.part ?? bytes.subarray(offset) })).then(reply);
}
const progress = async (host: TestHost, id: string) => (await host.get(`/inbox/upload-status?id=${id}`)).body as Body;
const stored = (server: ReturnType<typeof nextcloud>, id: string) => server.files.get(`${ROOT}/items/data -- ${id.slice(0, 8)}.bin`)!;
/** Nothing of an upload is left on this host or the server. */
function cleared(t: ReturnType<typeof inbox>) {
  expect(readdirSync(t.spool)).toEqual([]);
  expect([...t.server.folders].filter(f => f.startsWith(UPLOADS))).toEqual([]);
  expect([...t.server.files.keys()].filter(f => f.startsWith(UPLOADS))).toEqual([]);
}

test("add, list, show, get with a range, and rm work against the server", async () => {
  const t = inbox();
  const { body } = await add(t.host, "call the landlord");
  expect(t.server.names()).toEqual([`call the landlord -- ${body.id.slice(0, 8)}.txt`]);
  expect((await t.host.get("/inbox/list")).body).toMatchObject({ items: [{ id: body.id }] });
  expect((await t.host.get(`/inbox/show?id=${body.id}`)).body).toMatchObject({ text: "call the landlord" });
  const part = await t.host.fetch(new Request(`http://host/inbox/get?id=${body.id}`, { headers: { range: "bytes=5-7" } }));
  expect([part.status, await part.text()]).toEqual([206, "the"]);
  expect((await t.host.post("/inbox/rm", { id: body.id, confirm: true })).status).toBe(200);
  expect(t.server.names()).toEqual([]);
  t.server.files.delete(`${ROOT}/inbox.json`);
  expect(await t.host.get("/inbox/list")).toMatchObject({ status: 503, body: { code: "index_invalid" } });
});

test("an index that changed meanwhile (412) is read again and both changes are kept", async () => {
  const t = inbox();
  await add(t.host, "first");
  t.server.hooks.push((() => { let once = true; return (s, apply) => once && indexPut(s) ? (once = false, t.server.touch(), apply()) : undefined; })() as Hook);
  expect((await add(t.host, "second")).status).toBe(200);
  expect(t.server.index()).toMatchObject({ revision: 102, items: [{ title: "first" }, { title: "second" }] });
  expect(t.host.audit.filter(r => r.outcome === "attempted").length).toBe(2);
});

test("a locked index (423) is retried with growing pauses, and exhausting them is a clean 409", async () => {
  const t = inbox();
  await add(t.host, "first");
  on(t.server, indexPut, status(423), 3);
  expect((await add(t.host, "second")).status).toBe(200);
  expect(t.waits.length).toBe(3);
  const before = t.server.files.get(`${ROOT}/inbox.json`)!.toString();
  on(t.server, indexPut, status(423), Infinity);
  expect(await add(t.host, "third")).toMatchObject({ status: 409, body: { code: "conflict" }, applied: "no" });
  expect(t.server.files.get(`${ROOT}/inbox.json`)!.toString()).toBe(before);
  expect(t.server.sent.filter(indexPut).every(s => s.headers.get("if-match"))).toBe(true);
});

test("a file upload kept by a conflict is finished by the next status request", async () => {
  const t = inbox();
  await t.host.get("/inbox/list");
  on(t.server, indexPut, status(423), 6);
  const id = randomUUID(), bytes = randomBytes(2500);
  expect(await send(t.host, id, bytes)).toMatchObject({ status: 409, body: { code: "conflict" } });
  expect(await progress(t.host, id)).toMatchObject({ state: "done" });
  expect(t.server.index().items.length).toBe(1);
  cleared(t);
});

test("an index write that times out is checked: applied is success", async () => {
  const t = inbox();
  await t.host.get("/inbox/list");
  on(t.server, indexPut, lostAfter);
  expect((await add(t.host, "landed")).status).toBe(200);
  expect(t.server.index().items.length).toBe(1);
});

test("an index write that times out before landing is uncertain and keeps the file", async () => {
  const t = inbox();
  await t.host.get("/inbox/list");
  on(t.server, indexPut, timeout);
  const id = randomUUID();
  expect(await add(t.host, "lost", id)).toMatchObject({ status: 503, body: { code: "store_unavailable" }, applied: null });
  expect(t.server.index().items).toEqual([]);
  expect(t.server.names().length).toBe(1);
  // The same ID again reuses the file that is already there.
  expect((await add(t.host, "lost", id)).status).toBe(200);
  expect(t.server.names().length).toBe(1);
});

test("a large file goes up in chunks, resumes across requests and a restart, and is verified", async () => {
  const t = inbox();
  const bytes = randomBytes(3500), id = randomUUID();
  expect((await send(t.host, id, bytes, { part: bytes.subarray(0, 1700) })).body).toEqual({ state: "receiving", offset: 1700 });
  const again = inbox(t.server, t.dir);
  expect(await progress(again.host, id)).toEqual({ state: "receiving", offset: 1700 });
  expect((await send(again.host, id, bytes, { offset: 1700 })).body.state).toBe("done");
  expect(stored(t.server, id).equals(bytes)).toBe(true);
  const chunks = t.server.sent.filter(chunkPut);
  expect(chunks.map(s => s.path.split("/").pop())).toEqual(["00001", "00002", "00003", "00004"]);
  expect(chunks.every(s => s.headers.get("oc-total-length") === "3500" && s.headers.get("destination")!.startsWith(BASE))).toBe(true);
  expect(t.server.sent.find(move)!.headers.get("overwrite")).toBe("F");
  cleared(t);
});

test("a small file is one conditional PUT", async () => {
  const t = inbox();
  for (const size of [0, 1, 1000]) {
    const id = randomUUID(), bytes = randomBytes(size);
    expect((await send(t.host, id, bytes)).body.state).toBe("done");
    expect(stored(t.server, id).equals(bytes)).toBe(true);
  }
  expect(t.server.sent.filter(s => s.path.startsWith(UPLOADS))).toEqual([]);
});

test("bytes that do not match the announced hash are refused and leave nothing", async () => {
  for (const size of [500, 2500]) {
    const t = inbox();
    expect((await send(t.host, randomUUID(), randomBytes(size), { sha256: sha("other") })).body).toMatchObject({ state: "failed", offset: 0 });
    expect(t.server.names()).toEqual([]);
    expect(t.server.index().items).toEqual([]);
    cleared(t);
  }
});

test("a locked chunk or assembly is retried", async () => {
  const t = inbox();
  on(t.server, chunkPut, status(423), 2);
  on(t.server, move, status(423), 2);
  const id = randomUUID(), bytes = randomBytes(2500);
  expect((await send(t.host, id, bytes)).body.state).toBe("done");
  expect(stored(t.server, id).equals(bytes)).toBe(true);
});

test("an assembly that times out after it happened is success", async () => {
  const t = inbox();
  on(t.server, move, lostAfter);
  const id = randomUUID(), bytes = randomBytes(2500);
  expect((await send(t.host, id, bytes)).body.state).toBe("done");
  expect(t.server.sent.filter(move).length).toBe(1);
  cleared(t);
});

test("an assembly that times out before it happened keeps the upload, which status finishes", async () => {
  const t = inbox();
  // nginx's own answer when Nextcloud takes too long.
  on(t.server, move, status(504));
  const id = randomUUID(), bytes = randomBytes(2500);
  expect(await send(t.host, id, bytes)).toMatchObject({ status: 503, body: { code: "store_unavailable" }, applied: "no" });
  expect(await progress(t.host, id)).toMatchObject({ state: "done" });
  expect(stored(t.server, id).equals(bytes)).toBe(true);
  cleared(t);
});

test("a full server is storage_full and drops the upload", async () => {
  const t = inbox();
  await t.host.get("/inbox/list");
  on(t.server, chunkPut, status(507));
  expect(await send(t.host, randomUUID(), randomBytes(2500))).toMatchObject({ status: 507, body: { code: "storage_full" }, applied: "no" });
  on(t.server, move, status(507));
  expect(await send(t.host, randomUUID(), randomBytes(2500))).toMatchObject({ status: 507 });
  on(t.server, s => s.method === "PUT" && s.path.includes("/items/"), status(507));
  expect(await add(t.host, "x")).toMatchObject({ status: 507, body: { code: "storage_full" } });
  expect(t.server.index().items).toEqual([]);
  cleared(t);
});

test("an expired upload starts again from zero", async () => {
  const t = inbox();
  const bytes = randomBytes(3500), id = randomUUID();
  await send(t.host, id, bytes, { part: bytes.subarray(0, 2500) });
  for (const f of t.server.folders) if (f.startsWith(UPLOADS)) t.server.folders.delete(f);
  for (const f of t.server.files.keys()) if (f.startsWith(UPLOADS)) t.server.files.delete(f);
  expect(await send(t.host, id, bytes, { offset: 2500 })).toMatchObject({ status: 409, body: { offset: 0 } });
  expect((await send(t.host, id, bytes)).body.state).toBe("done");
  expect(stored(t.server, id).equals(bytes)).toBe(true);
  cleared(t);
});

test("an upload that expires while it is being added says to send it again", async () => {
  const t = inbox();
  on(t.server, move, status(404));
  const id = randomUUID(), bytes = randomBytes(2500);
  expect((await send(t.host, id, bytes)).body).toMatchObject({ state: "failed", offset: 0, error: expect.stringContaining("send it again") });
  expect((await send(t.host, id, bytes)).body.state).toBe("done");
});

test("a name that holds other content is never overwritten", async () => {
  const t = inbox();
  await t.host.get("/inbox/list");
  t.server.folders.add(`${ROOT}/items`);
  for (const size of [500, 2500]) {
    const id = randomUUID(), bytes = randomBytes(size);
    t.server.files.set(`${ROOT}/items/data -- ${id.slice(0, 8)}.bin`, Buffer.from("someone's"));
    expect((await send(t.host, id, bytes)).body.state).toBe("done");
    expect(stored(t.server, id).toString()).toBe("someone's");
    expect(t.server.files.get(`${ROOT}/items/data -- ${id}.bin`)!.equals(bytes)).toBe(true);
  }
});

test("a redirect is refused and the password goes nowhere else", async () => {
  const t = inbox();
  on(t.server, () => true, status(302, { location: "https://elsewhere.example.test/" }), Infinity);
  const result = await t.host.get("/inbox/list");
  expect(result).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
  expect((result.body as Body).error).toContain("redirect");
  expect(t.server.sent.length).toBe(1);
});

test("the password comes from its file and never appears in an answer", async () => {
  const t = inbox();
  await add(t.host, "x");
  writeFileSync(t.passwordFile, "rotated\n");
  const refused = await t.host.get("/inbox/list");
  expect(refused).toMatchObject({ status: 503, body: { code: "store_unavailable" } });
  chmodSync(t.passwordFile, 0o644);
  const open = await t.host.get("/inbox/list");
  expect((open.body as Body).error).toContain("readable by every user");
  rmSync(t.passwordFile);
  const gone = await t.host.get("/inbox/list");
  expect((gone.body as Body).error).toContain("cannot be read");
  expect(JSON.stringify([refused, open, gone, t.host.audit])).not.toMatch(/rotated|app-password|Basic/);
});

test("settings take a password file, never a password, and https unless plain http is asked for", () => {
  const webdav = { type: "webdav", url: BASE, username: "hx-inbox", passwordFile: "/etc/hx/inbox-password" };
  expect(realInboxDeps({ store: webdav }).store.index).toBe(`${BASE}inbox.json`);
  expect(realInboxDeps({ store: { ...webdav, url: "http://nas.example.test/dav", allowHttp: true } }).store.index).toBe("http://nas.example.test/dav/inbox.json");
  for (const bad of [
    { ...webdav, url: "http://nas.example.test/dav" }, { ...webdav, url: "https://user:hunter2@nas.example.test/dav" },
    { ...webdav, url: "ftp://nas.example.test" }, { ...webdav, password: "hunter2" }, { ...webdav, passwordFile: "relative" },
    { ...webdav, username: "a:b" }, { type: "webdav", url: BASE, username: "hx-inbox" },
  ]) {
    expect(() => realInboxDeps({ store: bad })).toThrow("expected");
    expect(() => realInboxDeps({ store: bad })).not.toThrow("hunter2");
  }
});
