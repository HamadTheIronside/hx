import { afterEach, describe, expect, test } from "bun:test";
import { defineProcedure, fail, isProcedureError, ProcedureError } from "@hx-exec/sdk";
import { createCoreApp } from "../src/host/core.ts";
import { diskPlugin, diskUsage, parseMounts, type DiskDeps } from "../plugins/disk/index.ts";
import { checkProcedures, openApiDocument } from "@hx-exec/sdk";
import { contractHash } from "../src/host/define.ts";
import { createGate } from "../src/host/gate.ts";
import type { LocalApi, LocalStatus, Whois } from "../src/host/localapi.ts";
import { FIRST_RETRY_MS, MAX_RETRY_MS, waitForAddress, type HostIO } from "../src/host/core.ts";
import { parseOperations } from "../src/spec.ts";

const OWNER = "owner@example.com";
const running = (over: Partial<NonNullable<LocalStatus["Self"]>> = {}, state = "Running"): LocalStatus => ({
  BackendState: state,
  Self: { HostName: "desktop", UserID: 1, TailscaleIPs: ["100.64.0.5", "fd7a:115c:a1e0::5"], ...over },
  User: { "1": { LoginName: OWNER }, "2": { LoginName: "guest@example.com" } },
});

interface FakeOpts {
  status?: () => LocalStatus | undefined;
  /** peer ip -> answer; an address missing from the map is not a tailnet peer (404). */
  peers?: Record<string, { status?: number; body?: Whois }>;
}

function fakeLocalApi(o: FakeOpts = {}) {
  const whoisCalls: string[] = [];
  const localapi: LocalApi = {
    status: async () => (o.status ? o.status() : running()),
    whois: async (addr) => {
      whoisCalls.push(addr);
      const hit = o.peers?.[addr.replace(/:\d+$/, "")];
      return hit ? { status: hit.status ?? 200, body: hit.body } : { status: 404 };
    },
  };
  return { localapi, whoisCalls };
}

const person = (login: string, tags?: string[]): { body: Whois } => ({ body: { Node: { Name: "laptop.tail1234.ts.net.", Tags: tags ?? null }, UserProfile: { LoginName: login } } });
const from = (address: string, port = 40000) => ({ requestIP: () => ({ address, port }) });
const request = (path = "/x") => new Request(`http://100.64.0.5:7710${path}`);

describe("whois gate", () => {
  const gateFor = (o: FakeOpts, now = () => 0) => {
    const f = fakeLocalApi(o);
    const handled: string[] = [];
    const gate = createGate({ localapi: f.localapi, now, handle: (r) => (handled.push(new URL(r.url).pathname), Response.json({ ok: true })) });
    return { ...f, gate, handled };
  };
  const status = async (g: ReturnType<typeof gateFor>, ip: string, server = from(ip)) => (await g.gate(request(), server)).status;

  test("the owner's device gets through (login compared case-insensitively); the answer for it is asked as ip:port", async () => {
    const g = gateFor({ peers: { "100.64.0.9": person("Owner@Example.com") } });
    expect(await status(g, "100.64.0.9")).toBe(200);
    expect(g.handled).toEqual(["/x"]);
    expect(g.whoisCalls).toEqual(["100.64.0.9:40000"]);
  });

  test("another user's device, a tagged node and an address tailscaled does not know are 403 and never reach the app", async () => {
    const g = gateFor({ peers: { "100.64.0.2": person("guest@example.com"), "100.64.0.3": person(OWNER, ["tag:server"]), "100.64.0.4": person("") } });
    expect(await status(g, "100.64.0.2")).toBe(403);
    expect(await status(g, "100.64.0.3")).toBe(403);
    expect(await status(g, "100.64.0.4")).toBe(403);
    expect(await status(g, "192.168.1.50")).toBe(403); // not a tailnet peer
    expect(await (await g.gate(request(), { requestIP: () => null })).json()).toEqual({ error: "unknown peer" });
    expect(g.handled).toEqual([]);
  });

  test("a node without an owner (tagged) accepts nobody; logged-out or unreachable tailscaled is 503", async () => {
    const tagged = gateFor({ status: () => running({ Tags: ["tag:server"] }), peers: { "100.64.0.9": person(OWNER) } });
    expect(await status(tagged, "100.64.0.9")).toBe(403);
    const loggedOut = gateFor({ status: () => running({}, "NeedsLogin"), peers: { "100.64.0.9": person(OWNER) } });
    expect(await status(loggedOut, "100.64.0.9")).toBe(503);
    const down = gateFor({ status: () => undefined, peers: { "100.64.0.9": person(OWNER) } });
    expect(await status(down, "100.64.0.9")).toBe(503);
    const broken = gateFor({ peers: { "100.64.0.9": { status: 500 } } });
    expect(await status(broken, "100.64.0.9")).toBe(503);
    for (const g of [tagged, loggedOut, down, broken]) expect(g.handled).toEqual([]);
  });

  test("an accepted peer is remembered for 10 s by IP; a refusal never is", async () => {
    let now = 0;
    const g = gateFor({ peers: { "100.64.0.9": person(OWNER), "100.64.0.2": person("guest@example.com") } }, () => now);
    await status(g, "100.64.0.9", from("100.64.0.9", 1));
    await status(g, "100.64.0.9", from("100.64.0.9", 2));
    expect(g.whoisCalls).toEqual(["100.64.0.9:1"]);
    now = 10_000;
    await status(g, "100.64.0.9", from("100.64.0.9", 3));
    expect(g.whoisCalls).toEqual(["100.64.0.9:1", "100.64.0.9:3"]);
    await status(g, "100.64.0.2");
    await status(g, "100.64.0.2");
    expect(g.whoisCalls.filter((a) => a.startsWith("100.64.0.2"))).toHaveLength(2);
  });
});

describe("waiting for the tailscale address", () => {
  const io = (statuses: (LocalStatus | undefined)[]) => {
    const sleeps: number[] = [];
    const log: string[] = [];
    let i = 0;
    const real: HostIO = {
      localapi: { status: async () => statuses[Math.min(i++, statuses.length - 1)], whois: async () => ({ status: 404 }) },
      serve: () => {
        throw new Error("not used");
      },
      sleep: async (ms) => void sleeps.push(ms),
      now: () => 0,
      log: (l) => void log.push(l),
    };
    return { io: real, sleeps, log };
  };

  test("retries with a doubling backoff capped at 30 s until tailscaled is running with an IPv4 address", async () => {
    const f = io([undefined, running({}, "NeedsLogin"), running({ TailscaleIPs: [] }), running(), ...[]]);
    expect(await waitForAddress(f.io, new AbortController().signal)).toEqual({ ip: "100.64.0.5", node: "desktop" });
    expect(f.sleeps).toEqual([FIRST_RETRY_MS, 2000, 4000]);
    expect(f.log).toEqual(["waiting for tailscale (tailscaled not reachable)"]); // said once, not on every retry

    const long = io([...Array(9).fill(undefined), running()]);
    await waitForAddress(long.io, new AbortController().signal);
    expect(long.sleeps).toEqual([1000, 2000, 4000, 8000, 16000, MAX_RETRY_MS, MAX_RETRY_MS, MAX_RETRY_MS, MAX_RETRY_MS]);
  });

  test("client transport cannot supply ingress or identity while LocalAPI is unavailable", async () => {
    const f = io([undefined, undefined, running()]);
    f.io.clientTransportConfigured = true;
    expect(await waitForAddress(f.io, new AbortController().signal)).toEqual({ ip: "100.64.0.5", node: "desktop" });
    expect(f.log.filter(line => line.includes("client-only"))).toHaveLength(1);
    expect(f.sleeps).toEqual([1000, 2000]);
  });

  test("shutting down while waiting returns nothing", async () => {
    const ac = new AbortController();
    const f = io([undefined]);
    f.io.sleep = async () => ac.abort();
    expect(await waitForAddress(f.io, ac.signal)).toBeUndefined();
  });
});

const disk = (over: Partial<DiskDeps> = {}): DiskDeps => ({
  readMounts: async () => "/dev/nvme0n1p2 / ext4 rw 0 0\n",
  statfs: async () => ({ bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 }),
  timeout: () => new Promise(() => {}),
  ...over,
});

describe("host app", () => {
  test("a secret-access procedure gets the freshly verified caller and the audit sink, and its path is marked fresh", async () => {
    const seen: unknown[] = [];
    const rows: unknown[] = [];
    const secret = defineProcedure({ module: "secrets", action: "list", summary: "s", method: "GET", path: "/secrets", hx: { readOnly: true, scope: "read", access: "secret" },
      response: {}, handler: async (ctx) => { seen.push(ctx.caller); await ctx.audit?.({ procedure: "secrets.list", outcome: "ok" }); return {}; } });
    const app = createCoreApp({ node: "desktop", version: "v", procedures: [secret], audit: async (row) => void rows.push(row), onError: () => {} });
    expect([...app.freshPaths]).toEqual(["/secrets"]);
    expect((await app(new Request("http://x/secrets"), "100.64.0.9", "write", OWNER)).status).toBe(200);
    expect((await app(new Request("http://x/secrets"), "100.64.0.9")).status).toBe(200);
    expect(seen).toEqual([OWNER, undefined]);
    expect(rows).toEqual([{ procedure: "secrets.list", outcome: "ok" }, { procedure: "secrets.list", outcome: "ok" }]);
  });

  test("a failing procedure is a 500 that leaks nothing, and is reported to the log hook", async () => {
    const errors: unknown[] = [];
    const boom = defineProcedure({ module: "disk", action: "usage", summary: "s", method: "GET", path: "/disk", hx: { readOnly: true, scope: "read" }, response: {}, handler: async () => Promise.reject(new Error("secret detail")) });
    const app = createCoreApp({ node: "desktop", version: "v", procedures: [boom], onError: (e) => errors.push(e) });
    const res = await app(new Request("http://x/disk"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Server Error" });
    expect(errors).toHaveLength(1);
  });

  test("a ProcedureError is its status with { error, hint? }, and is not logged", async () => {
    const errors: unknown[] = [];
    let thrown: unknown;
    const p = defineProcedure({ module: "bed", action: "read", summary: "s", method: "GET", path: "/bed", hx: { readOnly: true, scope: "read" }, response: {},
      handler: async () => { throw thrown; } });
    // A copy of the class from another load of the SDK (a plugin loaded by path) carries the same brand.
    const foreign = Object.assign(new Error("Busy"), { status: 503, [Symbol.for("hx.procedureError")]: true });
    const cases: [unknown, number, unknown][] = [
      [new ProcedureError(404, "No such bed", { hint: "list beds with: hx greenhouse beds" }), 404, { error: "No such bed", hint: "list beds with: hx greenhouse beds" }],
      [(() => { try { fail(409, "Bed is full"); } catch (e) { return e; } })(), 409, { error: "Bed is full" }],
      [new ProcedureError(200, "not an error status"), 500, { error: "not an error status" }],
      [foreign, 503, { error: "Busy" }],
    ];
    const app = createCoreApp({ node: "desktop", version: "v", procedures: [p], onError: (e) => errors.push(e) });
    for (const [error, status, body] of cases) {
      thrown = error;
      const res = await app(new Request("http://x/bed"));
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
    }
    expect(errors).toEqual([]);
    expect(isProcedureError(new Error("x"))).toBe(false);
    expect(new ProcedureError(400, "m", { cause: "c" }).cause).toBe("c");
  });
});

describe("plugin registry", () => {
  const p = (over: Record<string, unknown> = {}) => defineProcedure({ module: "disk", action: "usage", summary: "s", method: "GET", path: "/disk", hx: { readOnly: true, scope: "read" }, response: { type: "object" }, handler: async () => ({}), ...over });

  test("the document is what the cli routes: operationId, x-hx, response schema with display hints", () => {
    const doc = openApiDocument(diskPlugin(disk()), "desktop");
    const [op] = parseOperations(doc);
    expect(op).toMatchObject({ id: "disk.usage", module: "disk", action: "usage", method: "GET", path: "/disk", readOnly: true, scope: "read", confirm: false, stream: false });
    const item = op!.response!.properties!.grouped!.items!.properties!;
    expect(item.sizeBytes!["x-hx-format"]).toBe("bytes");
    expect(item.usePct!["x-hx-format"]).toBe("percent");
  });

  test("a repeated operationId or route, a bad id and a missing summary are refused", () => {
    expect(() => checkProcedures([p(), p({ path: "/other" })])).toThrow("repeated operationId disk.usage");
    expect(() => checkProcedures([p(), p({ action: "other" })])).toThrow("repeated route GET /disk");
    expect(() => checkProcedures([p({ module: "Disk" })])).toThrow("bad operation id");
    expect(() => checkProcedures([p({ summary: "" })])).toThrow("summary is required");
  });

  test("the contract hash follows the document and is a cache-file-safe token", () => {
    const a = openApiDocument([p()], "desktop");
    const b = openApiDocument([p({ summary: "changed" })], "desktop");
    expect(contractHash(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(contractHash(a)).toBe(contractHash(openApiDocument([p()], "desktop")));
    expect(contractHash(a)).not.toBe(contractHash(b));
  });
});

const MOUNTS = [
  "sysfs /sys sysfs rw,nosuid 0 0",
  "proc /proc proc rw 0 0",
  "/dev/nvme0n1p2 / btrfs rw,subvol=/root 0 0",
  "tmpfs /dev/shm tmpfs rw 0 0",
  "/dev/nvme0n1p2 /home btrfs rw,subvol=/home 0 0",
  "/dev/nvme0n1p1 /boot/efi vfat rw 0 0",
  "overlay /var/lib/docker/overlay2/x/merged overlay rw 0 0",
  "/dev/fuse /etc/cluster fuse rw 0 0",
  "lxcfs /var/lib/lxcfs fuse.lxcfs rw 0 0",
  "pool/media /mnt/pool/my\\040media zfs rw 0 0",
  "storage:/export /mnt/remote nfs4 rw 0 0",
  "/dev/sdb1 /mnt/old ext4 rw 0 0",
  "/dev/sdc1 /mnt/old ext4 rw 0 0",
  "squashfs /snap/core/1 squashfs ro 0 0",
  "",
].join("\n");

describe("disk plugin", () => {
  test("/proc/mounts: pseudo and container filesystems are skipped, octal escapes decoded, an over-mounted path listed once", () => {
    expect(parseMounts(MOUNTS)).toEqual([
      { device: "/dev/nvme0n1p2", mount: "/", fstype: "btrfs" },
      { device: "/dev/nvme0n1p2", mount: "/home", fstype: "btrfs" },
      { device: "/dev/nvme0n1p1", mount: "/boot/efi", fstype: "vfat" },
      { device: "pool/media", mount: "/mnt/pool/my media", fstype: "zfs" },
      { device: "storage:/export", mount: "/mnt/remote", fstype: "nfs4" },
      { device: "/dev/sdc1", mount: "/mnt/old", fstype: "ext4" },
    ]);
  });

  test("sizes come from statfs the way df computes them; unreadable, empty and hung mounts are left out", async () => {
    const stats: Record<string, { bsize: number; blocks: number; bfree: number; bavail: number } | "hang" | "deny"> = {
      "/": { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 }, // 600 used, 300 usable by users: 600/900 -> 67 %
      "/home": { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 },
      "/boot/efi": { bsize: 512, blocks: 2048, bfree: 2047, bavail: 2047 }, // 1 block used of 2048 -> ceil -> 1 %
      "/mnt/pool/my media": "deny",
      "/mnt/remote": "hang",
      "/mnt/old": { bsize: 1, blocks: 10, bfree: 0, bavail: 0 }, // full: 100 %
    };
    const result = await diskUsage({
      readMounts: async () => MOUNTS,
      statfs: async (path) => {
        const s = stats[path]!;
        if (s === "hang") return new Promise(() => {});
        if (s === "deny") throw new Error("EACCES");
        return s;
      },
      // A macrotask later than every statfs that answers at once, so only the hung mount loses.
      timeout: () => new Promise((resolve) => setImmediate(() => resolve("timeout"))),
    });
    expect(result).toEqual([
      { device: "/dev/nvme0n1p2", fstype: "btrfs", mount: "/", sizeBytes: 4096000, usedBytes: 2457600, availBytes: 1228800, usePct: 67 },
      { device: "/dev/nvme0n1p1", fstype: "vfat", mount: "/boot/efi", sizeBytes: 1048576, usedBytes: 512, availBytes: 1048064, usePct: 1 },
      { device: "/dev/sdc1", fstype: "ext4", mount: "/mnt/old", sizeBytes: 10, usedBytes: 10, availBytes: 0, usePct: 100 },
    ]);
  });
});
