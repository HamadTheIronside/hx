// Public plugin dispatch: discover the selected hosts, validate everywhere, confirm writes once,
// send each request exactly once. A lost write response is reported as uncertain, never retried.
import { NOT_APPLIED_HEADER } from "@hx-exec/sdk";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequest, distance, mustType, parseOpArgs, readStdinValues, readWriteOnly, type BuiltRequest, type ParsedOp, type Top } from "../args.ts";
import { jsonValue } from "../call-result.ts";
import { checkEnabledWithoutActions } from "../catalog.ts";
import { cachedCommands } from "../command-cache.ts";
import { discover } from "../discovery.ts";
import { transferFile } from "../file-transfer.ts";
import { checkPictureTarget, deliverPicture, mediaType, pictureHelp, readPicture, returnsPicture, withOut } from "../picture.ts";
import { eventLine, format, nodeSection, table, terminalSafe, type FormatOpts } from "../format.ts";
import { enableHint, isOfficialPlugin } from "../plugin-names.ts";
import { parseOperations } from "../spec.ts";
import { isSpecs, renderSpecs } from "../specs-format.ts";
import { parseSse } from "../sse.ts";
import { HxError, isGroup, namedPeers } from "../tailnet-inventory.ts";
import { fetchDirect } from "../tailnet-transport.ts";
import type { Deps, NodeInfo, Operation } from "../types.ts";
import { describeSchema } from "../validate.ts";
import { readClientConfig } from "./login.ts";

export const CALL_TIMEOUT_MS = 240_000;
/** A stream must answer with its headers this fast; the stream itself is not capped. */
export const STREAM_HEADERS_TIMEOUT_MS = 30_000;

export interface Target { node: NodeInfo; op: Operation }
export interface Outcome {
  ok: boolean;
  status: number;
  data?: unknown;
  /** A picture operation's answer: its bytes, never decoded as text. */
  picture?: { type: string; bytes: Buffer };
  error?: string;
  /** Writes only: the request may have applied. Inspect the target before retrying. */
  uncertain?: true;
  /** Groups only: an unreachable, unnamed node never seen serving the plugin. Listed, but not a failure. */
  skipped?: true;
}

/** A group's node that nothing is sent to. `answered`: it is up, it just does not serve what was asked. */
export interface Unreachable { name: string; self: boolean; error: string; skipped: boolean; named: boolean; answered: boolean }

export const operationsOf = (node: NodeInfo): Operation[] => node.doc ? parseOperations(node.doc, true) : [];
const route = (req: BuiltRequest) => req.path + (req.query ? "?" + req.query : "");

export function formatOptions(deps: Deps, full: boolean): FormatOpts {
  const color = deps.tty.stdout && !deps.env.NO_COLOR && deps.env.TERM !== "dumb";
  return { width: deps.tty.stdout && deps.columns ? deps.columns : 120, color, now: deps.now(), full };
}

/** Hosts reachable with the selector; offline or broken nodes are reported, not fatal, in a group. */
export async function hostsFor(deps: Deps, selector: string | undefined): Promise<NodeInfo[]> {
  const nodes = await discover(deps, selector, true);
  if (selector && !isGroup(selector)) {
    const [node] = nodes;
    if (!node?.doc || !node.baseUrl) throw new HxError(`@${node?.peer.name ?? selector}: ${node?.error ?? statusText(node)}`);
    return [node];
  }
  return nodes;
}

const statusText = (node?: NodeInfo) => node?.status === "offline" ? "offline" : node?.status === "no-host" ? "no hx host" : node?.error ?? "unreachable";

/**
 * The group's nodes that cannot answer, and named ones that do not serve the operation. A named node, one that
 * served the plugin before, or a broken hx host counts as a failure.
 */
export async function unreachable(nodes: NodeInfo[], module: string, action: string, selector: string | undefined, deps: Deps): Promise<Unreachable[]> {
  if (!isGroup(selector)) return [];
  const named = new Set(namedPeers(nodes, selector, (n) => n.peer));
  const serves = (n: NodeInfo) => operationsOf(n).some((op) => op.module === module && op.action === action);
  const down = nodes.filter((n) => n.status !== "ok" || named.has(n) && !serves(n));
  const cached = await cachedCommands(deps, down.map((n) => n.peer)).catch(() => []);
  const served = new Set(cached.filter(({ data }) => data!.modules.includes(module)).map(({ peer }) => peer.name));
  return down.map((n) => ({ name: n.peer.name, self: n.peer.self, named: named.has(n), answered: n.status === "ok",
    error: n.status === "ok" ? `does not serve "${module} ${action}"` : statusText(n),
    skipped: !named.has(n) && n.status !== "error" && !served.has(n.peer.name) }));
}

export function selectTargets(nodes: NodeInfo[], module: string, action: string, selector: string | undefined, deps: Deps, preferSelf = false, down: Unreachable[] = [], prefer?: string): Target[] {
  const ready = nodes.filter((n) => n.doc && n.baseUrl);
  const serving = ready.flatMap((node) => operationsOf(node).filter((op) => op.module === module && op.action === action).map((op) => ({ node, op })));
  const known = ready.some((node) => operationsOf(node).some((op) => op.module === module));
  // When every node that served the plugin is down, a group reports them instead of calling the plugin unknown.
  if (!serving.length && (known || !down.some((d) => !d.skipped && !d.answered))) {
    const at = selector && selector !== "all" ? (isGroup(selector) ? selector : nodes[0]!.peer.name) : undefined;
    const where = at ? ` on @${at}` : "";
    if (!known) for (const node of ready) checkEnabledWithoutActions(node, module);
    if (!known && at && isOfficialPlugin(module)) throw new HxError(`@${at}: ${enableHint(module)}`, 2);
    if (!known && !where && isOfficialPlugin(module)) throw new HxError(`plugin "${module}" is not enabled on any reachable host; add "${module}" to "plugins" in a host config and restart hx host`, 2);
    const ops = ready.flatMap(operationsOf);
    const near = known ? closest(action, ops.filter((op) => op.module === module).map((op) => op.action))
      : closest(module, ops.map((op) => op.module));
    throw new HxError((known ? `plugin "${module}" has no action "${action}"${where}` : `unknown plugin "${module}"${where}`)
      + (near ? ` (did you mean "${known ? `${module} ${near}` : near}"?)` : "") + gapHint(ready, module, action), 2);
  }
  if (serving.some((t) => t.op.access === "secret")) {
    // Secrets live on one operator host: never fan out, never guess between two.
    if (isGroup(selector)) throw new HxError(`"${module} ${action}" handles secrets and runs on one host only; choose @node`, 2);
  }
  if (isGroup(selector)) {
    for (const d of down) if (d.skipped && !d.self) deps.err(`hx: @${d.name}: ${d.error}, skipped\n`);
    return serving;
  }
  if (!selector && preferSelf) {
    const own = serving.find((t) => t.node.peer.self);
    if (own) return [own];
  }
  if (!selector && prefer) {
    const preferred = nodes.find((n) => n.peer.name.toLowerCase() === prefer.toLowerCase());
    // Never let another node stand in for the configured one just because that one is away.
    if (!preferred?.doc) throw new HxError(`"${module}" is set to run on @${prefer} ("prefer" in the client config), which ${preferred ? `is ${statusText(preferred)}` : "is not on this tailnet"}; choose @node`, 2);
    const chosen = serving.find((t) => t.node === preferred);
    if (chosen) return [chosen];
  }
  if (!selector && serving.length > 1) {
    throw new HxError(`"${module} ${action}" runs on ${serving.map((t) => "@" + t.node.peer.name).join(", ")}; choose @node or @all`, 2);
  }
  return serving;
}

/** The one known name within a small edit distance of a typo, if there is one. */
export function closest(typed: string, names: string[]): string | undefined {
  const limit = Math.max(1, Math.floor(typed.length / 3));
  const ranked = [...new Set(names)].map((name) => ({ name, d: distance(typed, name) })).filter((x) => x.d <= limit).sort((a, b) => a.d - b.d);
  return ranked.length && (ranked.length === 1 || ranked[0]!.d < ranked[1]!.d) ? ranked[0]!.name : undefined;
}

/** A missing command is a feature gap: when a selected host keeps gaps, say how to note this one there. */
function gapHint(ready: NodeInfo[], module: string, action: string): string {
  if (module === "gap") return "";
  const keeper = ready.find((node) => operationsOf(node).some((op) => op.module === "gap" && op.action === "add"));
  if (!keeper) return "";
  const at = ready.length > 1 ? `@${keeper.peer.name} ` : "";
  const words = `${module} ${action}`.replace(/[^\w .:@/-]/g, "").slice(0, 80);
  return `\nhx: missing? note it: hx ${at}gap add --title "<what hx should do>" --command "hx ${words}"`;
}

export function operationHelp(op: Operation, nodes: string[]): string {
  const lines = [`hx ${op.module} ${op.action}  ${op.summary}`, "",
    `usage: hx [@node${op.access === "secret" ? "" : "|@all"}] ${op.module} ${op.action}${op.flags.filter((f) => mustType(op, f)).map((f) => ` --${f.name} <${f.schema.type ?? "value"}>`).join("")} [flags]`];
  if (nodes.length) lines.push(`nodes: ${nodes.join(", ")}`);
  if (!op.readOnly) lines.push(`changes state: asks for confirmation, or pass --yes${op.confirm ? " (sends confirm: true)" : ""}`);
  lines.push(returnsPicture(op) ? pictureHelp(op) : op.stream ? "streams events until the host ends the stream (exit 0), the connection drops (exit 1) or Ctrl-C (exit 130); --json prints one JSON object per event"
    : "output: readable text; --json prints the response as JSON");
  const rows = op.flags.filter((f) => !f.secret).map((f) => [`--${f.name}`, describeSchema(f.schema) + (mustType(op, f) ? " (required)" : ""), f.description]);
  for (const f of op.flags.filter((f) => f.secret)) lines.push(`${f.name}: write-only, read from a hidden prompt or stdin (never a flag)`);
  if (op.access === "secret") lines.push("handles secrets: one host at a time, never with @all");
  if (op.rawBody) rows.push(["--body", "json" + (op.rawBody.required ? " (required)" : ""), "request body as JSON"]);
  if (rows.length) lines.push("", "flags:", table(["", "", ""], rows).split("\n").slice(1).map((l) => "  " + l).join("\n"));
  return lines.join("\n") + "\n";
}

/** `hx @node`, `hx [@node] <plugin>`: what the selected hosts serve. */
export async function listCommands(top: Top, deps: Deps): Promise<number> {
  const [module] = top.rest;
  const nodes = (await hostsFor(deps, top.selector ?? "all")).filter((n) => n.doc);
  const rows = nodes.flatMap((node) => operationsOf(node).filter((op) => !module || op.module === module).map((op) => ({ node: node.peer.name, op })));
  if (module && !rows.length) throw new HxError(`unknown plugin "${module}"`, 2);
  if (top.globals.json) {
    deps.out(jsonValue(rows.map(({ node, op }) => ({ node, module: op.module, action: op.action, summary: op.summary, readOnly: op.readOnly, stream: op.stream, flags: op.flags.map((f) => f.name) })), deps) + "\n");
    return 0;
  }
  const merged = new Map<string, { op: Operation; nodes: string[] }>();
  for (const { node, op } of rows) {
    const key = `${op.module} ${op.action}`;
    merged.get(key)?.nodes.push(node) ?? merged.set(key, { op, nodes: [node] });
  }
  const sorted = [...merged.values()].sort((a, b) => `${a.op.module} ${a.op.action}`.localeCompare(`${b.op.module} ${b.op.action}`));
  const fmt = formatOptions(deps, top.globals.full);
  deps.out(sorted.length ? table(["PLUGIN", "ACTION", "NODES", "SUMMARY"], sorted.map(({ op, nodes }) => [op.module, op.action, nodes.join(","),
    op.summary + (op.readOnly ? "" : "  [changes state]") + (op.stream ? "  [stream]" : "")]),
  { color: fmt.color, ...(deps.tty.stdout && !top.globals.full ? { width: fmt.width } : {}), fixed: [0, 1] }) + "\n" : "no plugins served\n");
  return 0;
}

/** The host's `{ error, hint? }` (or plain text) with the HTTP status: `error (HTTP 404)` and a `hint:` line. */
export async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  let error = "";
  let hint = "";
  try {
    const j = JSON.parse(text);
    if (typeof j?.error === "string") error = j.error;
    if (typeof j?.hint === "string") hint = j.hint;
  } catch { /* plain text */ }
  error ||= text.trim().slice(0, 300) || res.statusText || "request failed";
  return terminalSafe(error) + ` (HTTP ${res.status})` + (hint ? `\nhint: ${terminalSafe(hint.slice(0, 500))}` : "");
}

const errorCode = (e: unknown): string => {
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" ? code : "";
};

/** A failed connection in words that say what to check. Writes keep their own uncertain-outcome text. */
export function transportText(e: unknown, node: string, timeoutMs?: number): string {
  const message = (e as Error)?.message ?? String(e);
  const code = errorCode(e);
  const check = `is hx host running there? Check: hx @${node} nodes`;
  if ((e as Error)?.name === "TimeoutError" || code === "ETIMEDOUT" || /timed? ?out/i.test(message)) {
    return `no response from the hx host on @${node}${timeoutMs ? ` within ${Math.round(timeoutMs / 1000)} s` : ""}; ${check}`;
  }
  if (code === "ConnectionRefused" || code === "ECONNREFUSED" || /refused|unable to connect/i.test(message)) {
    return `cannot connect to the hx host on @${node} (connection refused); ${check}`;
  }
  if (code === "ConnectionClosed" || code === "ECONNRESET" || /reset|closed unexpectedly|socket hang up/i.test(message)) {
    return `the connection to @${node} dropped (${message}); ${check}`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /getaddrinfo|dns/i.test(message)) {
    return `cannot resolve the address of @${node} (${message}); check that Tailscale is up: tailscale status`;
  }
  if (/certificate|tls|ssl/i.test(message) || /^(ERR_TLS|CERT_|UNABLE_TO_VERIFY)/.test(code)) {
    return `TLS failed talking to @${node} (${message}); hx hosts serve plain HTTP on the tailnet, so check the address and any HX_TAILNET_PROXY`;
  }
  return `@${node}: ${message}`;
}

// 4xx means the host refused the request; anything else after dispatch leaves a write's effect unknown.
const refused = (status: number) => status >= 400 && status < 500 && status !== 408;

/** One request, one attempt. Writes never follow redirects and are never resent. */
export async function callOnce({ node, op }: Target, req: BuiltRequest, deps: Deps): Promise<Outcome> {
  if (op.upload || op.download) return transferFile({ node, op }, req, deps);
  const write = !op.readOnly;
  const label = `@${node.peer.name}: ${op.module} ${op.action}`;
  if (write && deps.signal.aborted) return { ok: false, status: 0, error: `${label}: stopped before sending; nothing was sent` };
  const images = returnsPicture(op) ? op.responseImages! : [];
  const headers: Record<string, string> = { accept: [...images, "application/json"].join(", ") };
  let body: string | undefined;
  if (req.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(req.body);
  }
  const made = op.flags.find((f) => f.uuid);
  const id = made && (req.body as Record<string, unknown> | undefined)?.[made.prop];
  const uncertain = (detail: string): Outcome => ({ ok: false, status: 0, uncertain: true,
    error: `${label}: outcome uncertain (${detail}). Inspect the target before retrying; hx did not repeat the write.`
      + (made && typeof id === "string" ? ` Repeating it with --${made.name} ${id} cannot add it twice.` : "") });
  let pending: Promise<Response>;
  try {
    // fetchDirect validates the route and proxy synchronously, before anything leaves this device.
    pending = fetchDirect(deps, node.baseUrl!, route(req), {
      method: op.method, headers, body, signal: AbortSignal.any([deps.signal, deps.timeoutSignal(CALL_TIMEOUT_MS)]),
    });
  } catch (e) {
    return { ok: false, status: 0, error: `${label}: ${(e as Error).message}; nothing was sent` };
  }
  let res: Response;
  try {
    res = await pending;
  } catch (e) {
    if (write) return uncertain(`response lost: ${(e as Error).message}`);
    return { ok: false, status: 0, error: transportText(e, node.peer.name, CALL_TIMEOUT_MS) };
  }
  if (!res.ok) {
    const [error, ...hint] = (await errorText(res)).split("\n");
    if (write && !refused(res.status) && res.headers.get(NOT_APPLIED_HEADER) !== "no") {
      const lost = uncertain(error!);
      return { ...lost, status: res.status, error: [lost.error, ...hint].join("\n") };
    }
    return { ok: false, status: res.status, error: [`${label}: ${error}`, ...hint].join("\n") };
  }
  let text: string;
  try {
    const type = mediaType(res);
    if (images.includes(type)) return { ok: true, status: res.status, picture: { type, bytes: await readPicture(res) } };
    text = await res.text();
  } catch (e) {
    if (write) return { ...uncertain(`response lost: ${(e as Error).message}`), status: res.status };
    return { ok: false, status: res.status, error: transportText(e, node.peer.name, CALL_TIMEOUT_MS) };
  }
  if (!text) return { ok: true, status: res.status, data: { ok: true } };
  try { return { ok: true, status: res.status, data: JSON.parse(text) }; }
  catch { return { ok: true, status: res.status, data: text }; }
}

/** How a stream finished: the host ended it, the user stopped it, or it failed (refused, dropped, `event: error`). */
export interface StreamOutcome { ok: boolean; status: number; error?: string; ended?: "host" | "stopped" }

/** The `event: error` payload: `{ error, hint? }` as the fleet journal follow sends it, or plain text. */
function eventError(data: string): string {
  try {
    const j = JSON.parse(data);
    if (typeof j?.error === "string") return terminalSafe(j.error) + (typeof j.hint === "string" ? `\nhint: ${terminalSafe(j.hint)}` : "");
  } catch { /* plain text */ }
  return terminalSafe(data.trim().slice(0, 300)) || "stream failed";
}

async function stream({ node, op }: Target, req: BuiltRequest, deps: Deps, write: (data: string) => void): Promise<StreamOutcome> {
  const name = node.peer.name;
  // Bounded wait for the response headers only: a dead host fails, a quiet stream runs as long as it likes.
  const headers = new AbortController();
  const deadline = deps.timeoutSignal(STREAM_HEADERS_TIMEOUT_MS);
  const expire = () => headers.abort(deadline.reason);
  deadline.addEventListener("abort", expire, { once: true });
  let receiving = false;
  try {
    // A POST stream (exec.run) carries its JSON body like any other call.
    const body = req.body === undefined ? {} : { body: JSON.stringify(req.body) };
    const res = await fetchDirect(deps, node.baseUrl!, route(req), { method: op.method,
      headers: { accept: "text/event-stream", ...(req.body === undefined ? {} : { "content-type": "application/json" }) }, ...body,
      signal: AbortSignal.any([deps.signal, headers.signal]) });
    deadline.removeEventListener("abort", expire);
    receiving = true;
    if (!res.ok) return { ok: false, status: res.status, error: `@${name}: ${await errorText(res)}` };
    if (res.body) {
      for await (const event of parseSse(res.body)) {
        if (event.event === "error") return { ok: false, status: res.status, error: `@${name}: ${eventError(event.data)}` };
        write(event.data);
      }
    }
    return { ok: true, status: res.status, ended: "host" };
  } catch (e) {
    if (deps.signal.aborted) return { ok: true, status: 0, ended: "stopped" };
    if (receiving) return { ok: false, status: 0, error: `@${name}: stream interrupted: ${(e as Error).message}` };
    return { ok: false, status: 0, error: transportText(headers.signal.aborted ? headers.signal.reason : e, name, STREAM_HEADERS_TIMEOUT_MS) };
  } finally {
    deadline.removeEventListener("abort", expire);
  }
}

const NODE_COLORS = ["\x1b[36m", "\x1b[35m", "\x1b[34m", "\x1b[32m", "\x1b[33m"];

/** `[lab]  ` prefixes for fan-out streams, padded to one width and coloured per node on a colour terminal. */
function streamPrefixes(names: string[], color: boolean): Map<string, string> {
  const width = Math.max(...names.map((n) => n.length)) + 2;
  return new Map(names.map((n, i) => {
    const tag = `[${n}]`;
    return [n, (color ? NODE_COLORS[i % NODE_COLORS.length] + tag + "\x1b[0m" : tag) + " ".repeat(width - tag.length + 1)];
  }));
}

async function streamAll(built: { target: Target; req: BuiltRequest }[], fan: boolean, json: boolean, opts: FormatOpts, deps: Deps): Promise<number> {
  const prefixes = streamPrefixes(built.map((b) => b.target.node.peer.name), opts.color);
  const results = await Promise.all(built.map(({ target, req }) => stream(target, req, deps, (data) => {
    const name = target.node.peer.name;
    let value: unknown = data;
    let parsed = true;
    try { value = JSON.parse(data); } catch { parsed = false; /* plain text event */ }
    if (json) {
      deps.out(JSON.stringify(fan ? { node: name, data: value } : value) + "\n");
      return;
    }
    const line = parsed ? eventLine(value, target.op.response, opts) : terminalSafe(data);
    deps.out((fan ? prefixes.get(name)! : "") + line + "\n");
  })));
  results.forEach((r, i) => {
    const name = built[i]!.target.node.peer.name;
    if (!r.ok) deps.err(`hx: ${r.error}\n`);
    else if (r.ended === "host" && deps.tty.stderr) deps.err(`hx: @${name}: stream ended by host\n`);
  });
  if (!results.every((r) => r.ok)) return 1;
  return results.some((r) => r.ended === "stopped") ? 130 : 0;
}

/** What a successful call prints: a resumable upload answers with the result inside its progress. */
const resultSchema = (op: Operation) => op.upload?.status ? op.response?.properties?.result ?? op.response : op.response;

async function confirmWrites(targets: Target[], module: string, action: string, top: Top, deps: Deps): Promise<boolean> {
  if (top.globals.yes || targets.every((t) => t.op.readOnly)) return true;
  const names = targets.filter((t) => !t.op.readOnly).map((t) => "@" + t.node.peer.name).join(", ");
  if (!(deps.tty.stdin && deps.tty.stderr)) throw new HxError(`"${module} ${action}" changes state on ${names}; pass --yes to confirm`, 2);
  return deps.prompt(`${module} ${action} changes state on ${names}. Continue? [y/N] `);
}

/** Fill in the ids the client makes, and turn a value too long for its request into an upload of a temporary file. */
async function prepare(targets: Target[], parsed: ParsedOp[]): Promise<() => Promise<void>> {
  const folders: string[] = [];
  const cleanup = async () => { for (const folder of folders) await rm(folder, { recursive: true, force: true }); };
  for (const [i, { node, op }] of targets.entries()) {
    const values = parsed[i]!.values;
    for (const f of op.flags) if (f.uuid && !values.has(f.name)) values.set(f.name, [randomUUID()]);
    const long = op.flags.find((f) => f.uploadOver && Buffer.byteLength(values.get(f.name)?.[0] ?? "") > f.uploadOver.bytes);
    if (!long || parsed[i]!.errors.length) continue;
    const { action, name } = long.uploadOver!;
    const upload = operationsOf(node).find((o) => o.module === op.module && o.action === action && o.upload);
    if (!upload) continue;
    const folder = await mkdtemp(join(tmpdir(), "hx-value-"));
    folders.push(folder);
    const file = join(folder, name);
    await writeFile(file, values.get(long.name)![0]!, { mode: 0o600 });
    const kept = [...values].filter(([flag]) => flag !== long.name && upload.flags.some((f) => f.name === flag));
    targets[i] = { node, op: upload };
    parsed[i] = { values: new Map([...kept, ["file", [file]]]), errors: [] };
  }
  return cleanup;
}

/** `hx [@node|@all] <plugin> <action> [flags]`. */
export async function runPlugin(top: Top, deps: Deps, preferSelf = false): Promise<number> {
  const [module, action, ...flags] = top.rest;
  if (!module) throw new HxError("usage: hx [@node|@all] <plugin> <action> [flags]", 2);
  if (top.passthrough) throw new HxError(`${module} does not take arguments after --`, 2);
  if (!action) return listCommands(top, deps);
  // exec.run's events are base64 output and an exit status that only `hx run` decodes and returns; through this
  // generic path the command's failure would exit 0.
  if (module === "exec" && action === "run" && !top.globals.help)
    throw new HxError(`exec run is the transport behind hx run; use: hx @${top.selector ?? "<node>"} run -- <command...>`, 2);
  const prefer = top.selector ? undefined : (await readClientConfig(deps)).prefer[module];
  const nodes = await hostsFor(deps, top.selector);
  const down = top.globals.help ? [] : await unreachable(nodes, module, action, top.selector, deps);
  const targets = selectTargets(nodes, module, action, top.selector, deps, preferSelf, down, prefer)
    .map(({ node, op }) => ({ node, op: withOut(op) }));
  const failed = down.filter((d) => !d.skipped);
  if (top.globals.help) {
    deps.out(operationHelp(targets[0]!.op, targets.map((t) => t.node.peer.name)));
    return 0;
  }
  const parsed = targets.map((target) => parseOpArgs(target.op, flags));
  await readStdinValues(targets.map((t) => t.op), parsed, deps);
  await readWriteOnly(targets.map((t) => t.op), parsed, deps);
  const cleanup = await prepare(targets, parsed);
  try { return await send(top, targets, parsed, down, deps); }
  finally { await cleanup(); }
}

/** A readable answer. The hardware inventory has its own view: the generic one folds wide rows into a field count. */
function readable(op: Operation, node: string, data: unknown, opts: FormatOpts): string {
  if (op.module === "specs" && op.action === "collect" && isSpecs(data)) return renderSpecs({ nodes: [{ node, inventory: data }] })!.split("\n").slice(2).join("\n");
  return format(data, resultSchema(op), opts);
}

async function send(top: Top, targets: Target[], parsed: ParsedOp[], down: Unreachable[], deps: Deps): Promise<number> {
  const [module, action] = top.rest as [string, string];
  const failed = down.filter((d) => !d.skipped);
  const built: { target: Target; req: BuiltRequest }[] = [];
  const problems = new Set<string>();
  for (const [i, target] of targets.entries()) {
    const { req, errors } = buildRequest(target.op, parsed[i]!, !target.op.readOnly);
    if (req) built.push({ target, req });
    for (const e of errors) problems.add(targets.length > 1 ? `@${target.node.peer.name}: ${e}` : e);
  }
  if (problems.size) throw new HxError([...problems].join("\nhx: ") + `\nTry: hx ${module} ${action} --help`, 2);
  const missed = down.filter((d) => d.named);
  if (missed.length && targets.some((t) => !t.op.readOnly)) {
    throw new HxError(`${missed.map((d) => `@${d.name}: ${d.error}`).join("; ")}; nothing was sent`);
  }
  if (targets.some((t) => t.op.upload || t.op.download) && (targets.length > 1 || isGroup(top.selector))) {
    throw new HxError(`"${module} ${action}" moves one file; choose one @node`, 2);
  }
  const picture = built.some((b) => returnsPicture(b.target.op));
  if (picture) {
    if (targets.length > 1 || isGroup(top.selector)) throw new HxError(`"${module} ${action}" moves one file; choose one @node`, 2);
    await checkPictureTarget(`${module} ${action}`, built[0]!.req.file, top.globals.json, deps);
  }
  if (!await confirmWrites(targets, module, action, top, deps)) {
    deps.err("aborted\n");
    return 1;
  }
  const fan = built.length > 1 || isGroup(top.selector);
  const opts = formatOptions(deps, top.globals.full);

  if (built.some((b) => b.target.op.stream)) {
    if (!built.every((b) => b.target.op.stream)) throw new HxError("targets disagree on whether this operation streams; choose one node", 2);
    for (const d of failed) deps.err(`hx: @${d.name}: ${d.error}\n`);
    const code = await streamAll(built, fan, top.globals.json, opts, deps);
    return failed.length ? 1 : code;
  }

  const results = await Promise.all(built.map(({ target, req }) => callOnce(target, req, deps)));
  if (!fan) {
    const r = results[0]!;
    if (!r.ok) throw new HxError(r.error!, 1);
    if (picture) {
      if (!r.picture) throw new HxError(`@${built[0]!.target.node.peer.name}: ${module} ${action}: the answer is not a picture`);
      const saved = await deliverPicture(r.picture.bytes, r.picture.type, built[0]!.req.file, deps);
      if (saved) deps.out((top.globals.json ? jsonValue(saved, deps) : format(saved, undefined, opts)) + "\n");
      return 0;
    }
    deps.out(top.globals.json ? jsonValue(r.data, deps) + "\n" : readable(built[0]!.target.op, built[0]!.target.node.peer.name, r.data, opts) + "\n");
    return 0;
  }
  const rows: { name: string; op?: Operation; r: Outcome }[] = [
    ...built.map((b, i) => ({ name: b.target.node.peer.name, op: b.target.op, r: results[i]! })),
    ...down.map((d) => ({ name: d.name, r: { ok: false, status: 0, error: d.error, ...(d.skipped ? { skipped: true as const } : {}) } })),
  ];
  if (top.globals.json) {
    deps.out(jsonValue(Object.fromEntries(rows.map(({ name, r }) => [name, r.ok ? { ok: true, status: r.status, data: r.data ?? null }
      : { ok: false, status: r.status, error: r.error, ...(r.uncertain ? { outcome: "uncertain" } : {}), ...(r.skipped ? { skipped: true } : {}) }])), deps) + "\n");
  } else {
    const inner = { ...opts, width: Math.max(20, opts.width - 2) };
    // Skipped nodes are already named on stderr.
    deps.out(rows.filter(({ r }) => !r.skipped).map(({ name, op, r }) => {
      // The section names the node; the error need not repeat `@node: plugin action:`.
      const label = `@${name}: ${op?.module} ${op?.action}: `;
      return nodeSection(name, r.ok ? { ok: true, body: readable(op!, name, r.data, inner) }
        : { ok: false, error: r.error!.startsWith(label) ? r.error!.slice(label.length) : r.error! }, opts);
    }).join("\n\n") + "\n");
  }
  return rows.every(({ r }) => r.ok || r.skipped) ? 0 : 1;
}
