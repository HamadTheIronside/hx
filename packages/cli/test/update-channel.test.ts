// Public signed update channel: verification, tamper refusal, rollback protection, staged and
// post-install checks with automatic restore, opt-in automatic updates, and key rotation.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateKey, nextRelease, rotationDrill, signKeyring, signRelease, type Signer } from "../scripts/release-sign.ts";
import { publicMain } from "../src/public.ts";
import { autoUpdate, downloadRelease, readChannelState, rollback, scheduleAutoUpdate, selfUpdateBlocker, TRUST_ROOT, updateFromChannel } from "../src/update-channel/apply.ts";
import { autoDue, inWindow, parseUpdatePolicy, type UpdatePolicy } from "../src/update-channel/policy.ts";
import { parseKeyring, signerFromPem, unconfigured, type Keyring, type Role } from "../src/update-channel/trust.ts";
import { makeKit, type Kit } from "./helpers.ts";

const kits: Kit[] = [];
afterEach(() => kits.splice(0).forEach((k) => k.cleanup()));

const BASE = "https://updates.example.test/hx";
const REPO = "https://example.test/owner/hx";
const NOW = Date.parse("2026-12-14T03:30:00Z");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OLD = "0.1.0";

const key = () => { const k = generateKey(); return { ...k, signer: signerFromPem(k.pem) }; };
type Key = ReturnType<typeof key>;
const entry = (k: Key, roles: Role[]) => ({ alg: "ed25519" as const, public: k.publicKey, roles });
const ring = (version: number, keys: [Key, Role[]][]): Keyring =>
  parseKeyring({ schema: "hx-keyring/v1", version, repository: REPO, keys: Object.fromEntries(keys.map(([k, r]) => [k.keyid, entry(k, r)])), thresholds: { root: 1, release: 1, attestation: 1 } });

const root = key(), offline = key(), releaser = key(), builder = key();
const V1 = ring(1, [[root, ["root"]], [offline, ["root"]], [releaser, ["release"]], [builder, ["attestation"]]]);

/** A fake executable: `hx version --json` reports the version written in it, unless told to fail. */
const binary = (version: string, flags = "") => Buffer.from(`HXBIN ${version} ${flags}`);

interface Channel { files: Map<string, Uint8Array>; hits: string[] }

function publish(ch: Channel, o: { version: string; sequence: number; keyring?: number; release?: Signer; attest?: Signer; bytes?: Uint8Array; repository?: string; issued?: number; expiresMs?: number }) {
  const files = signRelease({
    channel: "stable", version: o.version, sequence: o.sequence, commit: COMMIT, repository: o.repository ?? REPO, builder: "test-builder",
    keyring: o.keyring ?? 1, issued: o.issued ?? NOW - 3600_000, expiresMs: o.expiresMs ?? 30 * 86_400_000,
    assets: { "hx-linux-x64": o.bytes ?? binary(o.version), "hx-darwin-arm64": binary(o.version) }, prefix: `v${o.version}`,
  }, [o.release ?? releaser.signer], [o.attest ?? builder.signer]);
  for (const [path, bytes] of Object.entries(files)) ch.files.set(path, bytes);
}

function setup(o: { installed?: string; state?: object; config?: object } = {}) {
  const ch: Channel = { files: new Map(), hits: [] };
  const k = makeKit({ env: { HX_UPDATE_URL: BASE, HX_NO_UPDATE_CHECK: "", HX_CONFIG: "" }, version: o.installed ?? OLD, arch: "x64",
    exec: (argv) => {
      if (argv[1] !== "version" || !existsSync(argv[0]!)) return undefined;
      const [magic, version, flags] = readFileSync(argv[0]!, "utf8").split(" ");
      if (magic !== "HXBIN") return { code: 126, stdout: "", stderr: "exec format error" };
      // FAIL-INSTALLED: passes from the staging name, fails once it is the installed executable.
      if (flags === "FAIL-STAGED" || (flags === "FAIL-INSTALLED" && argv[0] === k.deps.execPath)) return { code: 1, stdout: "", stderr: "boom\n" };
      return { code: 0, stdout: JSON.stringify({ version }), stderr: "" };
    } });
  kits.push(k);
  k.setNow(NOW);
  (k.deps as { fetch: unknown }).fetch = async (url: string) => {
    const path = url.slice(BASE.length + 1);
    ch.hits.push(path);
    const body = ch.files.get(path);
    return body ? new Response(body) : new Response("not found", { status: 404 });
  };
  mkdirSync(join(k.home, "bin"));
  writeFileSync(k.deps.execPath, binary(o.installed ?? OLD));
  chmodSync(k.deps.execPath, 0o755);
  if (o.state) { mkdirSync(join(k.home, "cache", "hx"), { recursive: true }); writeFileSync(join(k.home, "cache", "hx", "update-channel.json"), JSON.stringify(o.state)); }
  if (o.config) { const path = join(k.home, "config.json"); writeFileSync(path, JSON.stringify(o.config)); k.deps.env.HX_CONFIG = path; }
  const installed = () => readFileSync(k.deps.execPath, "utf8");
  const strays = () => readdirSync(join(k.home, "bin")).filter((n) => n !== "hx" && n !== ".hx.previous");
  return { k, ch, installed, strays, update: (extra: object = {}) => updateFromChannel(k.deps, { channel: "stable", root: V1, ...extra }) };
}

const tamper = (bytes: Uint8Array, edit: (o: { artifacts: Record<string, { sha256: string }> }) => void) => {
  const envelope = JSON.parse(Buffer.from(bytes).toString());
  const body = JSON.parse(Buffer.from(envelope.payload, "base64").toString());
  edit(body);
  return Buffer.from(JSON.stringify({ ...envelope, payload: Buffer.from(JSON.stringify(body)).toString("base64") }));
};

describe("signed channel", () => {
  test("downloads another platform's verified binary without installing", async () => {
    const { k, ch, installed } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    const dir = join(k.home, "out");
    const options = { dir, channel: "stable", root: V1, platform: "darwin-arm64" };
    await expect(downloadRelease(k.deps, { ...options, version: "9.9.9" })).rejects.toThrow("offers 0.2.0, not 9.9.9");
    expect(await downloadRelease(k.deps, options)).toBe(0);
    expect(readdirSync(dir)).toEqual(["hx-darwin-arm64"]);
    expect(readFileSync(join(dir, "hx-darwin-arm64"), "utf8")).toBe(binary("0.2.0").toString());
    expect(installed()).toBe(binary(OLD).toString());
  });

  test("verifies keyring, manifest, attestation and digest, then swaps atomically and keeps the previous build", async () => {
    const { k, ch, installed, strays, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    expect(await update()).toEqual({ code: 0, from: OLD, to: "0.2.0" });
    expect(installed()).toBe(binary("0.2.0").toString());
    expect(readFileSync(join(k.home, "bin", ".hx.previous"), "utf8")).toBe(binary(OLD).toString());
    expect(strays()).toEqual([]);
    expect(ch.hits).toEqual(["keyring/2.json", "channel/stable.json", "v0.2.0/attestation.json", "v0.2.0/hx-linux-x64"]);
    expect(k.out()).toBe(`hx updated: ${OLD} -> 0.2.0 (stable #2, commit 0123456789ab, keyring v1)\n`);
    expect(await readChannelState(k.deps)).toMatchObject({ sequence: 2, version: "0.2.0", keyring: 1 });
  });

  test("dry run verifies everything but downloads and installs nothing", async () => {
    const { k, ch, installed, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    expect((await update({ dryRun: true })).code).toBe(0);
    expect(installed()).toBe(binary(OLD).toString());
    expect(ch.hits).not.toContain("v0.2.0/hx-linux-x64");
    expect(k.out()).toContain("verified 0.1.0 -> 0.2.0");
  });

  describe("tampered updates are refused and nothing is replaced", () => {
    const cases: [string, (ch: Channel) => void, RegExp][] = [
      ["artifact bytes swapped on the server", (ch) => ch.files.set("v0.2.0/hx-linux-x64", binary("6.6.6")), /checksum mismatch for hx-linux-x64/],
      ["artifact grown on the server", (ch) => ch.files.set("v0.2.0/hx-linux-x64", binary("0.2.0", "EVIL")), /hx-linux-x64 is larger than 12 bytes/],
      ["manifest digest edited after signing", (ch) => ch.files.set("channel/stable.json", tamper(ch.files.get("channel/stable.json")!, (m) => { m.artifacts["hx-linux-x64"]!.sha256 = "0".repeat(64); })), /release manifest: signature verification failed/],
      ["manifest signed by an unknown key", (ch) => publish(ch, { version: "0.2.0", sequence: 2, release: key().signer }), /release manifest: signature verification failed \(0 of 1/],
      ["manifest signed by the attestation key (wrong role)", (ch) => publish(ch, { version: "0.2.0", sequence: 2, release: builder.signer }), /release manifest: signature verification failed/],
      ["attestation signed by an unknown builder", (ch) => publish(ch, { version: "0.2.0", sequence: 2, attest: key().signer }), /attestation: signature verification failed/],
      ["attestation from another repository", (ch) => publish(ch, { version: "0.2.0", sequence: 2, repository: "https://example.test/fork/hx" }), /attestation: built from https:\/\/example.test\/fork\/hx/],
      ["attestation file replaced", (ch) => ch.files.set("v0.2.0/attestation.json", Buffer.from("{}")), /attestation checksum mismatch/],
      ["expired manifest (freeze attack)", (ch) => publish(ch, { version: "0.2.0", sequence: 2, issued: NOW - 40 * 86_400_000 }), /expired at/],
    ];
    test.each(cases)("%s", async (_name, attack, error) => {
      const { ch, installed, strays, update } = setup();
      publish(ch, { version: "0.2.0", sequence: 2 });
      attack(ch);
      await expect(update()).rejects.toThrow(error);
      expect(installed()).toBe(binary(OLD).toString());
      expect(strays()).toEqual([]);
    });
  });

  test("an older sequence is a rollback and is refused; a second release under one sequence is refused", async () => {
    const older = setup({ state: { sequence: 5, version: "0.2.3", keyring: 1 } });
    publish(older.ch, { version: "0.2.0", sequence: 2 });
    await expect(older.update()).rejects.toThrow("refusing rollback");
    const twin = setup({ state: { sequence: 2, version: "0.2.0", keyring: 1 } });
    publish(twin.ch, { version: "0.2.0-evil", sequence: 2 });
    await expect(twin.update()).rejects.toThrow("signed two releases with sequence 2");
  });

  test("a channel that stops serving a keyring rotation this device already saw is refused", async () => {
    const { ch, update } = setup({ state: { keyring: 2 } });
    publish(ch, { version: "0.2.0", sequence: 2 });
    await expect(update()).rejects.toThrow("hides a key rotation");
  });

  test("a build without signing keys fails closed", async () => {
    const { ch, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    await expect(update({ root: { ...V1, keys: {} } })).rejects.toThrow("carries no update signing keys");
  });

  test("plain http is refused unless on loopback", async () => {
    const { k, ch, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    k.deps.env.HX_UPDATE_URL = "http://updates.example.test/hx";
    await expect(update()).rejects.toThrow("must use https");
  });
});

describe("failure handling", () => {
  test("a build that fails its staged self-check is never installed", async () => {
    const { ch, installed, strays, update, k } = setup();
    publish(ch, { version: "0.2.0", sequence: 2, bytes: binary("0.2.0", "FAIL-STAGED") });
    await expect(update()).rejects.toThrow("failed its self-check (exit 1: boom); nothing was replaced");
    expect(installed()).toBe(binary(OLD).toString());
    expect(strays()).toEqual([]);
    expect((await readChannelState(k.deps)).failed).toMatchObject({ sequence: 2, version: "0.2.0" });
  });

  test("a build that fails after the swap is restored automatically and skipped by later automatic runs", async () => {
    const { k, ch, installed, strays, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2, bytes: binary("0.2.0", "FAIL-INSTALLED") });
    expect(await update()).toEqual({ code: 1, from: OLD, restored: true });
    expect(installed()).toBe(binary(OLD).toString());
    expect(strays()).toEqual([]);
    expect(k.err()).toContain("installed 0.2.0 failed its health check (exit 1: boom); restored 0.1.0");
    const state = await readChannelState(k.deps);
    expect(state.failed).toMatchObject({ sequence: 2, reason: "health check: exit 1: boom" });
    expect(state.sequence).toBeUndefined(); // the failed release was never accepted

    // Automatic runs leave it alone; a newer release is tried and clears the quarantine.
    expect((await update({ auto: true })).code).toBe(0);
    expect(k.out()).toContain("skipping 0.2.0: it failed here before");
    expect(installed()).toBe(binary(OLD).toString());
    publish(ch, { version: "0.2.1", sequence: 3 });
    expect(await update({ auto: true })).toEqual({ code: 0, from: OLD, to: "0.2.1" });
    expect((await readChannelState(k.deps)).failed).toBeUndefined();
  });

  test("--rollback restores the previous build and keeps automatic updates off the rolled-back release", async () => {
    const { k, ch, installed, update } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    await update();
    const updated = { ...k.deps, version: "0.2.0" };
    expect(await rollback(updated)).toBe(0);
    expect(installed()).toBe(binary(OLD).toString());
    expect(readFileSync(join(k.home, "bin", ".hx.previous"), "utf8")).toBe(binary("0.2.0").toString());
    expect((await readChannelState(k.deps)).failed).toMatchObject({ sequence: 2, version: "0.2.0", reason: "rolled back by hand" });
    expect((await update({ auto: true })).code).toBe(0);
    expect(installed()).toBe(binary(OLD).toString());
  });
});

describe("file modes", () => {
  // A root-installed hx is shared: the hx-host service user and every other account execute it.
  test("update and --rollback leave the installed and previous builds executable by everyone", async () => {
    const { k, ch, update } = setup();
    const mode = (name: string) => (statSync(join(k.home, "bin", name)).mode & 0o777).toString(8);
    publish(ch, { version: "0.2.0", sequence: 2 });
    await update();
    expect([mode("hx"), mode(".hx.previous")]).toEqual(["755", "755"]);
    expect(await rollback({ ...k.deps, version: "0.2.0" })).toBe(0);
    expect([mode("hx"), mode(".hx.previous")]).toEqual(["755", "755"]);
  });

  test("an install an earlier update left at 0700 is repaired by the next update and by --rollback", async () => {
    const { k, ch, update } = setup();
    const mode = (name: string) => (statSync(join(k.home, "bin", name)).mode & 0o777).toString(8);
    chmodSync(k.deps.execPath, 0o700);
    publish(ch, { version: "0.2.0", sequence: 2 });
    await update();
    expect([mode("hx"), mode(".hx.previous")]).toEqual(["755", "755"]);
    chmodSync(k.deps.execPath, 0o700);
    chmodSync(join(k.home, "bin", ".hx.previous"), 0o700);
    expect(await rollback({ ...k.deps, version: "0.2.0" })).toBe(0);
    expect([mode("hx"), mode(".hx.previous")]).toEqual(["755", "755"]);
  });
});

describe("key rotation", () => {
  test("the client follows a rotation the old root signed and then trusts only the new release key", async () => {
    const { k, ch, installed, update } = setup();
    const next = key();
    const v2 = ring(2, [[root, ["root"]], [offline, ["root"]], [next, ["release"]], [builder, ["attestation"]]]);
    ch.files.set("keyring/2.json", Buffer.from(JSON.stringify(signKeyring(v2, [root.signer]))));
    publish(ch, { version: "0.2.0", sequence: 2, keyring: 2, release: releaser.signer });
    await expect(update()).rejects.toThrow("signature verification failed (0 of 1 required release signature from keyring v2)");
    publish(ch, { version: "0.2.0", sequence: 2, keyring: 2, release: next.signer });
    expect((await update()).code).toBe(0);
    expect(installed()).toBe(binary("0.2.0").toString());
    expect((await readChannelState(k.deps)).keyring).toBe(2);
  });

  test("a rotation signed by a key outside the root role is refused", async () => {
    const { ch, update } = setup();
    const evil = key();
    ch.files.set("keyring/2.json", Buffer.from(JSON.stringify(signKeyring(ring(2, [[evil, ["root", "release", "attestation"]]]), [releaser.signer, evil.signer]))));
    publish(ch, { version: "0.2.0", sequence: 2 });
    await expect(update()).rejects.toThrow("keyring v2: signature verification failed");
  });

  test("rotation drill: release-key rotation, then root-key rotation", async () => {
    const steps = await rotationDrill(NOW);
    expect(steps).toContain("root key is replaced (keyring v3)");
    expect(steps.filter((s) => s.startsWith("refused:"))).toHaveLength(6);
  });
});

describe("two-key layout: root, and one release key that also attests", () => {
  const V = ring(1, [[root, ["root"]], [releaser, ["release", "attestation"]]]);
  const signed = (ch: Channel, signer = releaser.signer) => publish(ch, { version: "0.2.0", sequence: 2, release: signer, attest: signer });

  test("one release key signs a release the client installs", async () => {
    const { ch, installed, update } = setup();
    signed(ch);
    expect((await update({ root: V })).code).toBe(0);
    expect(installed()).toBe(binary("0.2.0").toString());
  });

  const cases: [string, (ch: Channel) => void, RegExp][] = [
    ["artifact bytes swapped", (ch) => ch.files.set("v0.2.0/hx-linux-x64", binary("6.6.6")), /checksum mismatch for hx-linux-x64/],
    ["manifest edited after signing", (ch) => ch.files.set("channel/stable.json", tamper(ch.files.get("channel/stable.json")!, (m) => { m.artifacts["hx-linux-x64"]!.sha256 = "0".repeat(64); })), /release manifest: signature verification failed/],
    ["attestation file replaced", (ch) => ch.files.set("v0.2.0/attestation.json", Buffer.from("{}")), /attestation checksum mismatch/],
    ["signed by an unknown key", (ch) => signed(ch, key().signer), /signature verification failed/],
    ["signed by the root key", (ch) => signed(ch, root.signer), /release manifest: signature verification failed/],
  ];
  test.each(cases)("refuses: %s", async (_name, attack, error) => {
    const { ch, installed, strays, update } = setup();
    signed(ch);
    attack(ch);
    await expect(update({ root: V })).rejects.toThrow(error);
    expect(installed()).toBe(binary(OLD).toString());
    expect(strays()).toEqual([]);
  });

  test("the signing tool takes the release key once, from stdin, and its verify refuses tampering", () => {
    const { k } = setup();
    const script = join(import.meta.dir, "../scripts/release-sign.ts");
    const run = (args: string[], stdin = "") => {
      const r = Bun.spawnSync([process.execPath, script, ...args], { cwd: k.home, stdin: Buffer.from(stdin), env: { PATH: process.env.PATH ?? "" } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const rootPath = join(k.home, "trust-root.json");
    writeFileSync(rootPath, JSON.stringify(V));
    mkdirSync(join(k.home, "assets"));
    writeFileSync(join(k.home, "assets", "hx-linux-x64"), binary("0.2.0"));
    const release = (...extra: string[]) => run(["release", "--dir", "assets", "--out", "channel", "--version", "0.2.0", "--sequence", "1", "--commit", COMMIT, "--repository", REPO, "--builder", "test", "--keyring", "1", "--release-key", "-", ...extra], releaser.pem);
    for (const extra of [[], ["--attestation-key", "-"]]) {
      expect(release(...extra)).toMatchObject({ code: 0, err: "" });
      expect(run(["verify", "--dir", "channel", "--root", rootPath])).toMatchObject({ code: 0, err: "" });
    }
    expect(release("--attestation-key").err).toContain("--attestation-key is required");
    writeFileSync(join(k.home, "channel", "v0.2.0", "hx-linux-x64"), binary("6.6.6"));
    const refused = run(["verify", "--dir", "channel", "--root", rootPath]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("does not match the manifest");
  });
});

describe("automatic updates", () => {
  const policy = (o: object = {}): UpdatePolicy => parseUpdatePolicy({ auto: true, checkInterval: "6h", window: { start: "03:00", end: "05:00", timeZone: "UTC" }, ...o }, "config");

  test("are off unless enabled, and outside the window do nothing", async () => {
    const { k, ch, installed } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    expect(await autoUpdate(k.deps, parseUpdatePolicy(undefined, "config"), V1)).toBe(0);
    k.setNow(Date.parse("2026-12-14T12:00:00Z"));
    expect(await autoUpdate(k.deps, policy(), V1)).toBe(0);
    expect(k.out()).toBe("automatic updates are off (set update.auto in the config file)\noutside the update window; nothing to do\n");
    expect(ch.hits).toEqual([]);
    expect(installed()).toBe(binary(OLD).toString());
  });

  test("inside the window they apply a verified release and record the result", async () => {
    const { k, ch, installed } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    expect(await autoUpdate(k.deps, policy(), V1)).toBe(0);
    expect(installed()).toBe(binary("0.2.0").toString());
    expect((await readChannelState(k.deps)).last).toEqual({ at: NOW, result: "updated 0.1.0 -> 0.2.0" });
  });

  test("a tampered release is refused automatically and recorded", async () => {
    const { k, ch, installed } = setup();
    publish(ch, { version: "0.2.0", sequence: 2, release: key().signer });
    await expect(autoUpdate(k.deps, policy(), V1)).rejects.toThrow("signature verification failed");
    expect(installed()).toBe(binary(OLD).toString());
    expect((await readChannelState(k.deps)).last?.result).toStartWith("refused: release manifest: signature verification failed");
  });

  test("the passive trigger starts one detached run per interval, only inside the window", async () => {
    const { k } = setup();
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(true);
    expect(k.spawned).toEqual([["detached", k.deps.execPath, "__auto-update"]]);
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(false);
    k.setNow(NOW + 6 * 3600_000 - 1);
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(false);
    k.setNow(Date.parse("2026-12-15T03:00:00Z"));
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(true);
    k.setNow(Date.parse("2026-12-16T06:00:00Z"));
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(false);
    k.deps.env.HX_NO_UPDATE_CHECK = "1";
    k.setNow(Date.parse("2026-12-17T03:00:00Z"));
    expect(await scheduleAutoUpdate(k.deps, policy())).toBe(false);
    expect(k.spawned).toHaveLength(2);
  });

  test("fleet, NixOS and source installs never update automatically", async () => {
    const { k } = setup();
    const fleet = { ...k.deps, launcher: "/usr/local/bin/hx", bundlePath: "/usr/local/lib/hx/hx.js" };
    expect(selfUpdateBlocker(fleet)).toContain("fleet hx install");
    expect(await scheduleAutoUpdate(fleet, policy())).toBe(false);
    await expect(updateFromChannel(fleet, { channel: "stable", auto: true, root: V1 })).rejects.toThrow("automatic updates are off for fleet builds");
    expect(selfUpdateBlocker({ ...k.deps, execPath: "/nix/store/abc-hx/bin/hx" })).toContain("NixOS");
    expect(selfUpdateBlocker({ ...k.deps, execPath: "/usr/bin/bun" })).toContain("source");
    expect(k.spawned).toEqual([]);
  });
});

describe("policy", () => {
  test("validates the config block and never silently enables anything", () => {
    expect(parseUpdatePolicy(undefined, "c")).toEqual({ auto: false, channel: "stable", intervalMs: 86_400_000 });
    for (const [raw, error] of [
      [{ auto: "yes" }, "update.auto must be true or false"],
      [{ checkInterval: "5m" }, "between 1h and 30d"],
      [{ checkInterval: "90d" }, "between 1h and 30d"],
      [{ autoo: true }, "update.autoo is unknown"],
      [{ window: { start: "3:00", end: "05:00" } }, "HH:MM"],
      [{ window: { start: "03:00", end: "05:00", timeZone: "Mars/Olympus" } }, "IANA time zone"],
      [{ window: { start: "03:00", end: "05:00", days: ["funday"] } }, "window.days"],
    ] as const) expect(() => parseUpdatePolicy(raw, "c")).toThrow(error);
  });

  test("windows honour time zone, days and midnight", () => {
    const night = parseUpdatePolicy({ window: { start: "23:00", end: "02:00", timeZone: "Asia/Tokyo", days: ["sun"] } }, "c").window;
    expect(inWindow(night, Date.parse("2026-12-13T14:30:00Z"))).toBe(true); // Sun 23:30 Tokyo
    expect(inWindow(night, Date.parse("2026-12-13T13:30:00Z"))).toBe(false); // Sun 22:30 Tokyo
    expect(inWindow(night, Date.parse("2026-12-12T14:30:00Z"))).toBe(false); // Sat 23:30 Tokyo
    expect(inWindow(night, Date.parse("2026-12-13T16:30:00Z"))).toBe(false); // Mon 01:30 Tokyo: days name the day of the check
    expect(autoDue({ auto: true, channel: "stable", intervalMs: 3600_000 }, NOW - 3600_000, NOW)).toBe(true);
    expect(autoDue({ auto: true, channel: "stable", intervalMs: 3600_000 }, NOW + 5, NOW)).toBe(true); // clock went backwards
    expect(autoDue({ auto: false, channel: "stable", intervalMs: 3600_000 }, undefined, NOW)).toBe(false);
  });
});

describe("public command", () => {
  test("update --status reports the policy and the channel state; bad combinations are usage errors", async () => {
    const { k } = setup({ config: { update: { auto: true, checkInterval: "12h", window: { start: "01:00", end: "04:00", days: ["sat", "sun"] } } }, state: { sequence: 2, version: "0.2.0", keyring: 1, checkedAt: NOW } });
    expect(await publicMain(["update", "--status"], k.deps)).toBe(0);
    expect(k.out()).toBe([
      `hx ${OLD}, channel stable at ${BASE}`,
      "automatic updates: on, every 12h, 01:00-04:00 UTC on sat,sun",
      "self-update: allowed",
      "last check: 2026-12-14T03:30:00.000Z",
      "accepted: 0.2.0 #2, keyring v1",
    ].join("\n") + "\n");
    for (const argv of [["update", "--auto", "--rollback"], ["update", "--rollback", "--channel", "beta"], ["update", "--json"], ["update", "--channel", "Bad!"], ["update", "--now"]]) {
      await expect(publicMain(argv, k.deps)).rejects.toThrow("usage: hx update");
    }
  });

  // Holds before the key ceremony (empty trust root) and after it (real keys, which tests do not have).
  test("the shipped build refuses a channel its trust root did not sign", async () => {
    const { k, ch, installed } = setup();
    publish(ch, { version: "0.2.0", sequence: 2 });
    await expect(publicMain(["update"], k.deps)).rejects.toThrow(unconfigured(TRUST_ROOT) ? "carries no update signing keys" : "signature verification failed");
    expect(installed()).toBe(binary(OLD).toString());
  });
});

describe("release-sign next: sequence and keyring come from the live channel", () => {
  const serve = (ch: Channel) => async (url: string) => {
    const bytes = ch.files.get(url.slice(BASE.length + 1));
    return bytes ? new Response(bytes) : new Response("missing", { status: 404 });
  };
  const empty = (): Channel => ({ files: new Map(), hits: [] });

  test("an empty channel starts at sequence 1 on the embedded keyring", async () => {
    expect(await nextRelease(BASE, "stable", "0.2.0", V1, serve(empty()))).toEqual({ version: "0.2.0", sequence: 1, keyring: 1 });
  });

  test("a new version moves one past the published sequence; re-signing the published version keeps it", async () => {
    const ch = empty();
    publish(ch, { version: "0.2.0", sequence: 4 });
    expect(await nextRelease(BASE, "stable", "0.3.0", V1, serve(ch))).toMatchObject({ sequence: 5, keyring: 1, published: { version: "0.2.0", sequence: 4 } });
    expect((await nextRelease(BASE, "stable", "0.2.0", V1, serve(ch))).sequence).toBe(4);
  });

  test("an expired manifest still counts for its sequence", async () => {
    const ch = empty();
    publish(ch, { version: "0.2.0", sequence: 2, issued: NOW - 100 * 86_400_000, expiresMs: 86_400_000 });
    expect((await nextRelease(BASE, "stable", "0.2.0", V1, serve(ch))).sequence).toBe(2);
  });

  test("the keyring is the newest one the chain proves", async () => {
    const ch = empty();
    const v2 = ring(2, [[root, ["root"]], [offline, ["root"]], [releaser, ["release"]], [builder, ["attestation"]]]);
    ch.files.set("keyring/2.json", Buffer.from(JSON.stringify(signKeyring(v2, [root.signer]))));
    expect((await nextRelease(BASE, "stable", "0.2.0", V1, serve(ch))).keyring).toBe(2);
  });

  test("a manifest the trust root does not accept, or a server error, is an error rather than a guess", async () => {
    const ch = empty();
    publish(ch, { version: "0.2.0", sequence: 3, release: key().signer });
    await expect(nextRelease(BASE, "stable", "0.3.0", V1, serve(ch))).rejects.toThrow("signature");
    await expect(nextRelease(BASE, "stable", "0.3.0", V1, async () => new Response("down", { status: 503 }))).rejects.toThrow("HTTP 503");
  });
});

describe("the boot service after an update", () => {
  async function updated(program: (execPath: string) => string) {
    const s = setup();
    const exec = s.k.deps.exec;
    s.k.deps.exec = async (argv, opts) => argv[0] !== "systemctl" ? exec(argv, opts)
      : { code: 0, stdout: argv[1] === "cat" ? `[Service]\nExecStart=${program(s.k.deps.execPath)} host\n` : "", stderr: "" };
    publish(s.ch, { version: "0.2.0", sequence: 2 });
    expect((await s.update()).code).toBe(0);
    return s;
  }

  test("restarts when it runs the replaced executable", async () => {
    const s = await updated((execPath) => execPath);
    expect(s.k.spawned).toEqual([["sudo", "systemctl", "restart", "hx-host"]]);
    expect(await rollback({ ...s.k.deps, version: "0.2.0" })).toBe(0);
    expect(s.k.spawned).toHaveLength(2);
  });

  test("is left alone when it runs another hx", async () => {
    const s = await updated(() => "/usr/local/bin/hx");
    expect(s.k.spawned).toEqual([]);
    expect(s.k.out()).toContain("hx-host runs /usr/local/bin/hx, not this hx; not restarted");
  });

  test("the install --auto-update timer needs no update.auto, but keeps the check interval", async () => {
    const due = setup();
    await publicMain(["__auto-update", "--timer"], due.k.deps).catch(() => {});
    expect((await readChannelState(due.k.deps)).checkedAt).toBe(NOW);
    const recent = setup({ state: { checkedAt: NOW - 3600_000 } });
    expect(await publicMain(["__auto-update", "--timer"], recent.k.deps)).toBe(0);
    expect((await readChannelState(recent.k.deps)).checkedAt).toBe(NOW - 3600_000);
    expect(recent.ch.hits).toEqual([]);
  });
});
