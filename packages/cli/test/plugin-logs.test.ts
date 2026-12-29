import { describe, expect, test } from "bun:test";
import {
  FOLLOW_MAX_ENTRIES, FOLLOW_MS, journalArgv, logsPlugin, logsSettings, parseJournalLine, PING_MS, procedures, READ_MS, unitName,
  type JournalRunner, type LogsDeps, type LogsSettings,
} from "../plugins/logs/index.ts";
import { spawnJournal } from "../plugins/logs/io.ts";
import { compilePatterns, escapeControls, MAX_MESSAGE, redact, safeMessage } from "../plugins/logs/redact.ts";
import { officialPlugins, readOnlyPreset } from "../src/host/plugins.ts";

const entry = (message: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ __REALTIME_TIMESTAMP: "1700000000000000", _SYSTEMD_UNIT: "nginx.service", PRIORITY: "6", MESSAGE: message, ...extra });

/** A journalctl stand-in: queued lines, then the end (read) or waits for more (live, a follow). */
function fakeJournal(lines: string[] = [], live = false) {
  const calls: { argv: string[]; signal: AbortSignal; closed: boolean }[] = [];
  const pending = [...lines];
  let state: "open" | "ended" | Error = live ? "open" : "ended";
  let notify = () => {};
  const run: JournalRunner = async function* (argv, signal) {
    const call = { argv, signal, closed: false };
    calls.push(call);
    const wake = () => notify();
    signal.addEventListener("abort", wake);
    try {
      for (;;) {
        signal.throwIfAborted();
        if (pending.length) { yield pending.shift()!; continue; }
        if (state === "ended") return;
        if (state instanceof Error) throw state;
        await new Promise<void>(resolve => { notify = resolve; });
      }
    } finally {
      call.closed = true;
      signal.removeEventListener("abort", wake);
    }
  };
  return {
    run, calls,
    push: (...more: string[]) => { pending.push(...more); notify(); },
    fail: (error: Error) => { state = error; notify(); },
  };
}

/** Deadlines and timers the test fires by hand. */
function harness(journal: ReturnType<typeof fakeJournal>) {
  const deadlines: { ms: number; controller: AbortController }[] = [];
  const timers: { ms: number; tick: () => void; stopped: boolean }[] = [];
  const deps: LogsDeps = {
    run: journal.run,
    deadline: ms => { const controller = new AbortController(); deadlines.push({ ms, controller }); return controller.signal; },
    every: (ms, tick) => { const timer = { ms, tick, stopped: false }; timers.push(timer); return () => { timer.stopped = true; }; },
  };
  return { deps, deadlines, timers };
}

const ALLOWED: LogsSettings = { units: ["nginx", "worker.service"] };

async function call(deps: LogsDeps, settings: LogsSettings | undefined, action: "read" | "follow", query: string, signal = new AbortController().signal) {
  const procedure = logsPlugin(deps, settings).find(p => p.action === action)!;
  const url = new URL(`http://server/${action === "read" ? "logs" : "logs/follow"}?${query}`);
  const result = await procedure.handler({ url, request: new Request(url.href, { signal }), node: "server", peer: "", otherWrites: () => 0 });
  return result as unknown;
}

const error = async (result: unknown) => {
  expect(result).toBeInstanceOf(Response);
  const response = result as Response;
  return { status: response.status, error: ((await response.json()) as { error: string }).error };
};

describe("settings", () => {
  test("defaults, normalisation and validation", () => {
    expect(logsSettings(undefined)).toEqual({ units: [], redact: [] });
    expect(logsSettings({ units: ["nginx", "nginx.service", "-.mount", "getty@tty1.service", "backup.timer"] }).units)
      .toEqual(["nginx.service", "-.mount", "getty@tty1.service", "backup.timer"]);
    expect(logsSettings({ redact: ["acct-[0-9]{6}"] }).redact.map(r => r.source)).toEqual(["acct-[0-9]{6}"]);
    const bad: [unknown, RegExp][] = [
      [[], /must be an object/],
      ["x", /must be an object/],
      [{ unit: ["x"] }, /unknown key unit \(known: units, redact\)/],
      [{ units: "nginx" }, /units must be an array/],
      [{ units: ["ng*nx"] }, /exact systemd unit names/],
      [{ units: ["a b"] }, /exact systemd unit names/],
      [{ units: ["getty@.service"] }, /exact systemd unit names/],
      [{ units: [7] }, /exact systemd unit names/],
      [{ units: Array.from({ length: 257 }, (_, i) => `u${i}`) }, /at most 256 units/],
      [{ redact: "x" }, /redact must be an array/],
      [{ redact: ["("] }, /redact\[0\] is not a valid regular expression/],
      [{ redact: [""] }, /1 to 256 characters/],
      [{ redact: ["x".repeat(257)] }, /1 to 256 characters/],
      [{ redact: Array.from({ length: 33 }, () => "x") }, /at most 32 patterns/],
      [{ redact: ["a*"] }, /matches the empty string/],
      [{ redact: ["(a+)+b"] }, /backtrack catastrophically/],
      [{ redact: ["(\\w*x){2,}"] }, /backtrack catastrophically/],
      [{ redact: ["(a)\\1"] }, /backreferences/],
    ];
    for (const [value, message] of bad) expect(() => logsSettings(value)).toThrow(message);
    expect(() => compilePatterns(["ok", "("])).toThrow(/redact\[1\]/);
  });

  test("unit names normalise: a bare name is a service", () => {
    expect(unitName("nginx")).toBe("nginx.service");
    expect(unitName("nginx.socket")).toBe("nginx.socket");
    expect(unitName("user@1000.service")).toBe("user@1000.service");
    for (const bad of ["", "a*", "../x", "x y", "foo@.service", "-x", 3]) expect(unitName(bad)).toBeUndefined();
  });
});

describe("requests", () => {
  test("a fresh host refuses every request with the setting to add, and never runs journalctl", async () => {
    const journal = fakeJournal([entry("hello")]);
    const { deps } = harness(journal);
    for (const action of ["read", "follow"] as const) for (const query of ["unit=nginx", ""]) {
      const { status, error: message } = await error(await call(deps, undefined, action, query));
      expect(status).toBe(403);
      expect(message).toContain('"settings": {"logs": {"units": [');
    }
    expect(journal.calls).toEqual([]);
    // The by-path export has no units either.
    const read = procedures.find(p => p.action === "read")!;
    const url = new URL("http://server/logs?unit=api");
    const { status, error: message } = await error(await read.handler({ url, request: new Request(url.href), node: "server", peer: "", otherWrites: () => 0 }));
    expect(status).toBe(403);
    expect(message).toContain('{"plugins": ["logs"], "settings": {"logs": {"units": ["api.service"]}}}');
  });

  test("a request names one allowed unit; other query values are validated", async () => {
    const journal = fakeJournal();
    const { deps } = harness(journal);
    const cases: [string, number, RegExp][] = [
      ["", 400, /unit is required: name one of nginx.service, worker.service/],
      ["unit=cron", 403, /unit cron.service is not allowed on this host \(allowed: nginx.service, worker.service\); add "cron.service"/],
      ["unit=ng*", 400, /Invalid systemd unit/],
      ["unit=nginx&unit=worker", 400, /Repeated unit/],
      ["unit=nginx&lines=0", 400, /lines must be/],
      ["unit=nginx&lines=2001", 400, /lines must be/],
      ["unit=nginx&lines=x", 400, /Invalid lines/],
      ["unit=nginx&since=yesterday", 400, /Invalid since/],
      ["unit=nginx&priority=8", 400, /priority must be 0–7/],
      ["unit=nginx&grep=", 400, /Invalid grep/],
    ];
    for (const [query, status, message] of cases) {
      const answer = await error(await call(deps, ALLOWED, "read", query));
      expect(answer.status).toBe(status);
      expect(answer.error).toMatch(message);
    }
    expect(journal.calls).toEqual([]);
    expect(await call(deps, ALLOWED, "read", "unit=nginx")).toEqual([]);
    expect(journal.calls[0]!.argv).toContain("--unit=nginx.service");
    expect(await call(deps, { units: ["worker"] }, "read", "")).toEqual([]);
    expect(journal.calls[1]!.argv).toContain("--unit=worker.service");
  });

  test("journalctl argv, exactly", () => {
    expect(journalArgv({}, "nginx.service", false)).toEqual(["journalctl", "--system", "--no-pager", "-o", "json",
      "--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT", "--lines=200", "--unit=nginx.service"]);
    expect(journalArgv({ since: "1h", lines: 50, priority: 3 }, "worker.service", true)).toEqual(["journalctl", "--system", "--no-pager", "-o", "json",
      "--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT", "--lines=50", "--unit=worker.service", "--since=-1h", "--priority=3", "--follow"]);
    expect(journalArgv({ since: "2026-12-01 10:00" }, "x.service", false)).toContain("--since=2026-12-01 10:00");
  });

  test("journal JSON lines parse, byte-array messages included", () => {
    expect(parseJournalLine(entry("hello"))).toEqual({ timestamp: "2023-11-14T22:13:20.000Z", unit: "nginx.service", priority: 6, message: "hello" });
    expect(parseJournalLine(entry([104, 105, 0xc3, 0xa9]))?.message).toBe("hié");
    expect(parseJournalLine(entry("x", { _SYSTEMD_UNIT: undefined, UNIT: "foo.service", PRIORITY: undefined }))).toMatchObject({ unit: "foo.service", priority: null });
    expect(parseJournalLine(entry("x", { _SYSTEMD_UNIT: undefined }))?.unit).toBe("");
    for (const bad of ["not json", "null", "3", entry(null), entry([300]), entry("x", { __REALTIME_TIMESTAMP: "nope" })])
      expect(parseJournalLine(bad)).toBeUndefined();
  });

  test("read returns safe lines; unusable lines are skipped; grep matches the redacted text", async () => {
    const lines = [entry("login ok password=hunter2"), "garbage", entry("\x1b[31mred\x1b[0m"), entry("plain")];
    const { deps } = harness(fakeJournal(lines));
    expect(await call(deps, ALLOWED, "read", "unit=nginx")).toEqual([
      { timestamp: "2023-11-14T22:13:20.000Z", unit: "nginx.service", priority: 6, message: "login ok password=[redacted]" },
      { timestamp: "2023-11-14T22:13:20.000Z", unit: "nginx.service", priority: 6, message: "\\u001b[31mred\\u001b[0m" },
      { timestamp: "2023-11-14T22:13:20.000Z", unit: "nginx.service", priority: 6, message: "plain" },
    ]);
    // A search for the secret finds nothing: grep never sees raw text.
    expect(await call(harness(fakeJournal(lines)).deps, ALLOWED, "read", "unit=nginx&grep=hunter2")).toEqual([]);
    expect((await call(harness(fakeJournal(lines)).deps, ALLOWED, "read", "unit=nginx&grep=%5Bredacted%5D")) as unknown[]).toHaveLength(1);
    // Owner patterns apply too, and a forged unit field is escaped.
    const custom = await call(harness(fakeJournal([entry("acct-123456 done", { _SYSTEMD_UNIT: "x\x1b]0;pwn\x07" })])).deps,
      { ...ALLOWED, redact: ["acct-[0-9]{6}"] }, "read", "unit=nginx") as { unit: string; message: string }[];
    expect(custom).toEqual([expect.objectContaining({ unit: "x\\u001b]0;pwn\\u0007", message: "[redacted] done" })]);
  });

  test("read failures: deadline is 504, journalctl failing is 502 with a redacted reason", async () => {
    const slow = fakeJournal([], true);
    const h = harness(slow);
    const pending = call(h.deps, ALLOWED, "read", "unit=nginx");
    await Promise.resolve();
    while (!h.deadlines.length) await Promise.resolve();
    expect(h.deadlines[0]!.ms).toBe(READ_MS);
    h.deadlines[0]!.controller.abort();
    expect(await error(await pending)).toEqual({ status: 504, error: "journal read timed out after 10s" });
    expect(slow.calls[0]!.closed).toBe(true);

    const broken = fakeJournal([entry("first")], true);
    const b = harness(broken);
    broken.fail(new Error("journalctl exited with 1: No journal files were opened due to insufficient permissions. token=abc"));
    const answer = await error(await call(b.deps, ALLOWED, "read", "unit=nginx"));
    expect(answer.status).toBe(502);
    expect(answer.error).toContain("insufficient permissions. token=[redacted]");
    expect(answer.error).toContain("systemd-journal group");
  });
});

describe("redaction", () => {
  const cases: [string, string][] = [
    ["Authorization: Bearer abc.def-123", "Authorization: Bearer [redacted]"],
    ["authorization=Basic dXNlcjpwYXNz", "authorization=Basic [redacted]"],
    ["Proxy-Authorization: s3cr3tvalue", "Proxy-Authorization: [redacted]"],
    ['{"authorization":"Bearer abcdefgh123"}', '{"authorization":"Bearer [redacted]"}'],
    ["curl -H bearer eyQ1234567890abc", "curl -H bearer [redacted]"],
    ["sent Basic dXNlcjpwYXNz to proxy", "sent Basic [redacted] to proxy"],
    ["db password=hunter2 ok", "db password=[redacted] ok"],
    ["DB_PASSWD = 'with space'", "DB_PASSWD = [redacted]"],
    ["client_secret=abc&next=1", "client_secret=[redacted]&next=1"],
    ["GITHUB_TOKEN=xyz other", "GITHUB_TOKEN=[redacted] other"],
    ["api_key=k1, apikey=k2; api-key=k3", "api_key=[redacted], apikey=[redacted]; api-key=[redacted]"],
    ["AWS_SECRET_ACCESS_KEY=wJalr/K7MDENG", "AWS_SECRET_ACCESS_KEY=[redacted]"],
    ['{"password": "p\\"w", "user": "alice"}', '{"password": "[redacted]", "user": "alice"}'],
    ['{"refresh_token":"r1","n":1}', '{"refresh_token":"[redacted]","n":1}'],
    ["fetch https://alice:pa55@example.com/x", "fetch https://alice:[redacted]@example.com/x"],
    ["git clone https://x-access-token:abc123@github.com/o/r", "git clone https://x-access-token:[redacted]@github.com/o/r"],
    [`using ${"ghp_" + "a".repeat(36)} now`, "using [redacted] now"],
    [`gho_${"B1".repeat(18)}`, "[redacted]"],
    [`github_pat_${"A1_".repeat(10)}`, "[redacted]"],
    ["key tskey-auth-kAbc123CNTRL-defGHI456", "key [redacted]"],
    ["slack xoxb-1234-5678-abcdefghij", "slack [redacted]"],
    ["aws AKIAIOSFODNN7EXAMPLE used", "aws [redacted] used"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig_nature-1", "jwt [redacted]"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY----- tail", "-----BEGIN RSA PRIVATE KEY----- [redacted] tail"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY----- [redacted]"],
    ["MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgHcTz6sE2I2yPB", "[redacted]"],
  ];
  test.each(cases)("%p", (input, output) => expect(redact(input)).toBe(output));

  test("ordinary lines are left alone", () => {
    const ordinary = [
      "Started nginx.service - A high performance web server.",
      "pam_unix(sudo:session): session opened for user root(uid=0) by owner(uid=1000)",
      "owner : TTY=pts/0 ; PWD=/home/owner ; USER=root ; COMMAND=/usr/bin/passwd",
      "Failed to refresh token: connection refused",
      "passwordless=true; max_tokens=4096 tokens=5",
      "Accepted publickey for owner from 100.64.0.2 port 51234 ssh2: ED25519 SHA256:abcDEF123",
      "basic authentication enabled; Bearer token expired",
      "GET https://example.com:8443/path@v2 200",
      "sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "eyJ is how base64 JSON starts",
    ];
    for (const line of ordinary) expect(redact(line)).toBe(line);
  });

  test("owner patterns run after the built-ins", () => {
    expect(redact("acct-123456 and acct-999999", compilePatterns(["acct-[0-9]{6}"]))).toBe("[redacted] and [redacted]");
  });

  test("terminal controls are escaped, tabs and newlines kept, and messages bounded", () => {
    expect(escapeControls("a\x1b[2J\rb\x07‮c d\x9b\te\nf")).toBe("a\\u001b[2J\\u000db\\u0007\\u202ec\\u2028d\\u009b\te\nf");
    const long = safeMessage(`password=x ${"y".repeat(MAX_MESSAGE)}`);
    expect(long.startsWith("password=[redacted] ")).toBe(true);
    expect(long.endsWith("…[truncated]")).toBe(true);
    expect(long.length).toBe(MAX_MESSAGE + "…[truncated]".length);
  });
});

/** Reads server-sent event text until `predicate` holds or the stream ends. */
async function readUntil(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }, seen: { text: string }, predicate: (text: string) => boolean) {
  const decoder = new TextDecoder();
  while (!predicate(seen.text)) {
    const { done, value } = await reader.read();
    if (done) return true;
    seen.text += decoder.decode(value, { stream: true });
  }
  return false;
}

describe("follow", () => {
  test("streams safe events with pings; a client disconnect stops pings and journalctl", async () => {
    const journal = fakeJournal([entry("token=abc first")], true);
    const h = harness(journal);
    const response = await call(h.deps, ALLOWED, "follow", "unit=nginx&grep=first") as Response;
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(h.timers.map(t => t.ms)).toEqual([PING_MS]);
    const reader = response.body!.getReader();
    const seen = { text: "" };
    await readUntil(reader, seen, text => text.includes("first"));
    expect(seen.text).toBe(`event: message\ndata: ${JSON.stringify({ timestamp: "2023-11-14T22:13:20.000Z", unit: "nginx.service", priority: 6, message: "token=[redacted] first" })}\n\n`);
    expect(journal.calls[0]!.argv.at(-1)).toBe("--follow");
    expect(h.deadlines.map(d => d.ms)).toEqual([FOLLOW_MS]);
    h.timers[0]!.tick();
    await readUntil(reader, seen, text => text.endsWith(": ping\n\n"));
    journal.push(entry("skipped by grep"), entry("first again"));
    await readUntil(reader, seen, text => text.includes("first again"));
    expect(seen.text).not.toContain("skipped by grep");
    await reader.cancel();
    expect(journal.calls[0]!.signal.aborted).toBe(true);
    expect(journal.calls[0]!.closed).toBe(true);
    expect(h.timers[0]!.stopped).toBe(true);
  });

  test("the request signal aborting stops journalctl and ends the stream", async () => {
    const journal = fakeJournal([], true);
    const h = harness(journal);
    const request = new AbortController();
    const response = await call(h.deps, ALLOWED, "follow", "unit=nginx", request.signal) as Response;
    const reader = response.body!.getReader();
    const reading = readUntil(reader, { text: "" }, () => false);
    while (!journal.calls.length) await Promise.resolve();
    request.abort();
    expect(await reading).toBe(true);
    expect(journal.calls[0]!.closed).toBe(true);
    expect(h.timers[0]!.stopped).toBe(true);
  });

  test("ends after five minutes", async () => {
    const journal = fakeJournal([], true);
    const h = harness(journal);
    const response = await call(h.deps, ALLOWED, "follow", "unit=nginx") as Response;
    const reader = response.body!.getReader();
    const reading = readUntil(reader, { text: "" }, () => false);
    while (!h.deadlines.length) await Promise.resolve();
    h.deadlines[0]!.controller.abort();
    expect(await reading).toBe(true);
    expect(journal.calls[0]!.closed).toBe(true);
    expect(h.timers[0]!.stopped).toBe(true);
  });

  test(`ends after ${FOLLOW_MAX_ENTRIES} journal entries`, async () => {
    const journal = fakeJournal(Array.from({ length: FOLLOW_MAX_ENTRIES + 5 }, (_, i) => entry(`n${i}`)), true);
    const h = harness(journal);
    const response = await call(h.deps, ALLOWED, "follow", "unit=nginx") as Response;
    const text = await response.text();
    expect(text.match(/^event: message$/gm)).toHaveLength(FOLLOW_MAX_ENTRIES);
    expect(text).toContain(`"n${FOLLOW_MAX_ENTRIES - 1}"`);
    expect(text).not.toContain(`"n${FOLLOW_MAX_ENTRIES}"`);
    expect(journal.calls[0]!.closed).toBe(true);
  });

  test("a failing journal sends event: error and closes", async () => {
    const journal = fakeJournal([entry("one")], true);
    const h = harness(journal);
    const response = await call(h.deps, ALLOWED, "follow", "unit=nginx") as Response;
    const reader = response.body!.getReader();
    const seen = { text: "" };
    await readUntil(reader, seen, text => text.includes("one"));
    journal.fail(new Error("journalctl exited with 1"));
    expect(await readUntil(reader, seen, () => false)).toBe(true);
    expect(seen.text.endsWith('event: error\ndata: {"error":"Journal follow failed"}\n\n')).toBe(true);
    expect(h.timers[0]!.stopped).toBe(true);
  });
});

describe("catalog", () => {
  test("read-only and in the preset", () => {
    expect(officialPlugins.logs.access).toBe("read");
    expect(officialPlugins.logs.changelog).toBe("apps/hx/cli/plugins/logs/CHANGELOG.md");
    expect(officialPlugins.logs.procedures().every(p => p.hx.readOnly && p.module === "logs")).toBe(true);
    expect(readOnlyPreset()).toContain("logs");
    expect(() => officialPlugins.logs.procedures({ units: ["*"] } as LogsSettings)).toThrow(/exact systemd unit names/);
  });
});

describe("journalctl process", () => {
  const script = (code: string) => [process.execPath, "-e", code];

  test("lines as they arrive; a nonzero exit throws with the first stderr line", async () => {
    const lines: string[] = [];
    await expect((async () => {
      for await (const line of spawnJournal(script('process.stdout.write("a\\nb\\n\\nc"); console.error("\\nboom: denied"); process.exit(3)'), new AbortController().signal)) lines.push(line);
    })()).rejects.toThrow(/exited with 3: boom: denied$/);
    expect(lines).toEqual(["a", "b", "", "c"]);
  });

  test("abort kills the child mid-stream", async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    await expect((async () => {
      for await (const line of spawnJournal(script('console.log("ready"); setInterval(() => {}, 1000)'), stop.signal)) {
        seen.push(line);
        stop.abort();
      }
    })()).rejects.toThrow();
    expect(seen).toEqual(["ready"]);
  });
});
