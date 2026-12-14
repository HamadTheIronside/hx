// Public module dispatch: discover the selected hosts, validate everywhere, confirm writes once,
// send each request exactly once. A lost write response is reported as uncertain, never retried.
import { buildRequest, distance, parseOpArgs, type BuiltRequest, type Top } from "../args.ts";
import { jsonValue } from "../call-result.ts";
import { discover } from "../discovery.ts";
import { eventLine, format, nodeSection, table, terminalSafe, type FormatOpts } from "../format.ts";
import { enableHint, isOfficialPlugin } from "../plugin-names.ts";
import { parseOperations } from "../spec.ts";
import { parseSse } from "../sse.ts";
import { HxError } from "../tailnet-inventory.ts";
import { fetchDirect } from "../tailnet-transport.ts";
import type { Deps, NodeInfo, Operation } from "../types.ts";
import { describeSchema } from "../validate.ts";

export const CALL_TIMEOUT_MS = 240_000;
/** A stream must answer with its headers this fast; the stream itself is not capped. */
export const STREAM_HEADERS_TIMEOUT_MS = 30_000;

export interface Target { node: NodeInfo; op: Operation }
export interface Outcome {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
  /** Writes only: the request may have applied. Inspect the target before retrying. */
  uncertain?: true;
}

export const operationsOf = (node: NodeInfo): Operation[] => node.doc ? parseOperations(node.doc, true) : [];
const route = (req: BuiltRequest) => req.path + (req.query ? "?" + req.query : "");

export function formatOptions(deps: Deps, full: boolean): FormatOpts {
  const color = deps.tty.stdout && !deps.env.NO_COLOR && deps.env.TERM !== "dumb";
  return { width: deps.tty.stdout && deps.columns ? deps.columns : 120, color, now: deps.now(), full };
}

/** Hosts reachable with the selector; offline or broken nodes are reported, not fatal, under @all. */
export async function hostsFor(deps: Deps, selector: string | undefined): Promise<NodeInfo[]> {
  const nodes = await discover(deps, selector === "all" ? undefined : selector, true);
  if (selector && selector !== "all") {
    const [node] = nodes;
    if (!node?.doc || !node.baseUrl) throw new HxError(`@${node?.peer.name ?? selector}: ${node?.error ?? statusText(node)}`);
    return [node];
  }
  return nodes;
}

const statusText = (node?: NodeInfo) => node?.status === "offline" ? "offline" : node?.status === "no-host" ? "no hx host" : node?.error ?? "unreachable";

export function selectTargets(nodes: NodeInfo[], module: string, action: string, selector: string | undefined, deps: Deps, preferSelf = false): Target[] {
  const ready = nodes.filter((n) => n.doc && n.baseUrl);
  const serving = ready.flatMap((node) => operationsOf(node).filter((op) => op.module === module && op.action === action).map((op) => ({ node, op })));
  if (!serving.length) {
    const known = ready.some((node) => operationsOf(node).some((op) => op.module === module));
    const where = selector && selector !== "all" ? ` on @${nodes[0]!.peer.name}` : "";
    if (!known && where && isOfficialPlugin(module)) throw new HxError(`@${nodes[0]!.peer.name}: ${enableHint(module)}`, 2);
    if (!known && !where && isOfficialPlugin(module)) throw new HxError(`plugin "${module}" is not enabled on any reachable host; add "${module}" to "plugins" in a host config and restart hx host`, 2);
    const ops = ready.flatMap(operationsOf);
    const near = known ? closest(action, ops.filter((op) => op.module === module).map((op) => op.action))
      : closest(module, ops.map((op) => op.module));
    throw new HxError((known ? `plugin "${module}" has no action "${action}"${where}` : `unknown plugin "${module}"${where}`)
      + (near ? ` (did you mean "${known ? `${module} ${near}` : near}"?)` : "") + gapHint(ready, module, action), 2);
  }
  if (serving.some((t) => t.op.access === "secret")) {
    // Secrets live on one operator host: never fan out, never guess between two.
    if (selector === "all") throw new HxError(`"${module} ${action}" handles secrets and runs on one host only; choose @node`, 2);
  }
  if (selector === "all") {
    for (const n of nodes) if (!n.peer.self && n.status !== "ok") deps.err(`hx: @${n.peer.name}: ${statusText(n)}, skipped\n`);
    return serving;
  }
  if (!selector && preferSelf) {
    const own = serving.find((t) => t.node.peer.self);
    if (own) return [own];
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
    `usage: hx [@node${op.access === "secret" ? "" : "|@all"}] ${op.module} ${op.action}${op.flags.filter((f) => f.required && !f.secret).map((f) => ` --${f.name} <${f.schema.type ?? "value"}>`).join("")} [flags]`];
  if (nodes.length) lines.push(`nodes: ${nodes.join(", ")}`);
  if (!op.readOnly) lines.push(`changes state: asks for confirmation, or pass --yes${op.confirm ? " (sends confirm: true)" : ""}`);
  lines.push(op.stream ? "streams events until the host ends the stream (exit 0), the connection drops (exit 1) or Ctrl-C (exit 130); --json prints one JSON object per event"
    : "output: readable text; --json prints the response as JSON");
  const rows = op.flags.filter((f) => !f.secret).map((f) => [`--${f.name}`, describeSchema(f.schema) + (f.required ? " (required)" : ""), f.description]);
  for (const f of op.flags.filter((f) => f.secret)) lines.push(`${f.name}: write-only, read from a hidden prompt or stdin (never a flag)`);
  if (op.access === "secret") lines.push("handles secrets: one host at a time, never with @all");
  if (op.rawBody) rows.push(["--body", "json" + (op.rawBody.required ? " (required)" : ""), "request body as JSON"]);
  if (rows.length) lines.push("", "flags:", table(["", "", ""], rows).split("\n").slice(1).map((l) => "  " + l).join("\n"));
  return lines.join("\n") + "\n";
}

/** `hx @node`, `hx [@node] <module>`: what the selected hosts serve. */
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
  const write = !op.readOnly;
  const label = `@${node.peer.name}: ${op.module} ${op.action}`;
  if (write && deps.signal.aborted) return { ok: false, status: 0, error: `${label}: stopped before sending; nothing was sent` };
  const headers: Record<string, string> = { accept: "application/json" };
  let body: string | undefined;
  if (req.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(req.body);
  }
  const uncertain = (detail: string): Outcome => ({ ok: false, status: 0, uncertain: true,
    error: `${label}: outcome uncertain (${detail}). Inspect the target before retrying; hx did not repeat the write.` });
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
    throw new HxError(transportText(e, node.peer.name, CALL_TIMEOUT_MS));
  }
  if (!res.ok) {
    const [error, ...hint] = (await errorText(res)).split("\n");
    if (write && !refused(res.status)) {
      const lost = uncertain(error!);
      return { ...lost, status: res.status, error: [lost.error, ...hint].join("\n") };
    }
    return { ok: false, status: res.status, error: [`${label}: ${error}`, ...hint].join("\n") };
  }
  let text: string;
  try { text = await res.text(); } catch (e) {
    if (write) return { ...uncertain(`response lost: ${(e as Error).message}`), status: res.status };
    throw new HxError(transportText(e, node.peer.name, CALL_TIMEOUT_MS));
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
    const res = await fetchDirect(deps, node.baseUrl!, route(req), { method: op.method, headers: { accept: "text/event-stream" },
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

async function confirmWrites(targets: Target[], module: string, action: string, top: Top, deps: Deps): Promise<boolean> {
  if (top.globals.yes || targets.every((t) => t.op.readOnly)) return true;
  const names = targets.filter((t) => !t.op.readOnly).map((t) => "@" + t.node.peer.name).join(", ");
  if (!(deps.tty.stdin && deps.tty.stderr)) throw new HxError(`"${module} ${action}" changes state on ${names}; pass --yes to confirm`, 2);
  return deps.prompt(`${module} ${action} changes state on ${names}. Continue? [y/N] `);
}

/**
 * A write-only field (a secret) comes from a hidden terminal prompt or stdin, once, after the other flags parsed.
 * Nothing about the value reaches an error message.
 */
async function readWriteOnly(targets: Target[], parsed: ReturnType<typeof parseOpArgs>[], deps: Deps): Promise<void> {
  const names = new Set(targets.flatMap((t) => t.op.flags.filter((f) => f.secret).map((f) => f.name)));
  if (!names.size || parsed.some((p) => p.errors.length)) return;
  if (names.size > 1) throw new HxError(`this operation has more than one write-only field (${[...names].map((n) => "--" + n).join(", ")}); hx reads only one`, 2);
  const [name] = names;
  if (!deps.readSecret) throw new HxError(`--${name} is write-only and this client cannot read a hidden value`, 2);
  let value: string | undefined;
  try { value = await deps.readSecret(); } catch { value = undefined; }
  if (!value) throw new HxError(`expected --${name} from a hidden prompt or stdin (non-empty UTF-8); nothing was sent`, 2);
  for (const p of parsed) p.values.set(name!, [value]);
}

/** `hx [@node|@all] <plugin> <action> [flags]`. */
export async function runModule(top: Top, deps: Deps, preferSelf = false): Promise<number> {
  const [module, action, ...flags] = top.rest;
  if (!module) throw new HxError("usage: hx [@node|@all] <plugin> <action> [flags]", 2);
  if (top.passthrough) throw new HxError(`${module} does not take arguments after --`, 2);
  if (!action) return listCommands(top, deps);
  const nodes = await hostsFor(deps, top.selector);
  const targets = selectTargets(nodes, module, action, top.selector, deps, preferSelf);
  if (top.globals.help) {
    deps.out(operationHelp(targets[0]!.op, targets.map((t) => t.node.peer.name)));
    return 0;
  }
  const built: { target: Target; req: BuiltRequest }[] = [];
  const problems = new Set<string>();
  const parsed = targets.map((target) => parseOpArgs(target.op, flags));
  await readWriteOnly(targets, parsed, deps);
  for (const [i, target] of targets.entries()) {
    const { req, errors } = buildRequest(target.op, parsed[i]!, !target.op.readOnly);
    if (req) built.push({ target, req });
    for (const e of errors) problems.add(targets.length > 1 ? `@${target.node.peer.name}: ${e}` : e);
  }
  if (problems.size) throw new HxError([...problems].join("\nhx: ") + `\nTry: hx ${module} ${action} --help`, 2);
  if (!await confirmWrites(targets, module, action, top, deps)) {
    deps.err("aborted\n");
    return 1;
  }
  const fan = built.length > 1 || top.selector === "all";
  const opts = formatOptions(deps, top.globals.full);

  if (built.some((b) => b.target.op.stream)) {
    if (!built.every((b) => b.target.op.stream)) throw new HxError("targets disagree on whether this operation streams; choose one node", 2);
    return streamAll(built, fan, top.globals.json, opts, deps);
  }

  const results = await Promise.all(built.map(({ target, req }) => callOnce(target, req, deps)));
  if (!fan) {
    const r = results[0]!;
    if (!r.ok) throw new HxError(r.error!, 1);
    deps.out(top.globals.json ? jsonValue(r.data, deps) + "\n" : format(r.data, built[0]!.target.op.response, opts) + "\n");
    return 0;
  }
  if (top.globals.json) {
    deps.out(jsonValue(Object.fromEntries(built.map((b, i) => {
      const r = results[i]!;
      return [b.target.node.peer.name, r.ok ? { ok: true, status: r.status, data: r.data ?? null }
        : { ok: false, status: r.status, error: r.error, ...(r.uncertain ? { outcome: "uncertain" } : {}) }];
    })), deps) + "\n");
  } else {
    const inner = { ...opts, width: Math.max(20, opts.width - 2) };
    deps.out(built.map((b, i) => {
      const r = results[i]!;
      const name = b.target.node.peer.name;
      // The section names the node; the error need not repeat `@node: module action:`.
      const label = `@${name}: ${b.target.op.module} ${b.target.op.action}: `;
      return nodeSection(name, r.ok ? { ok: true, body: format(r.data, b.target.op.response, inner) }
        : { ok: false, error: r.error!.startsWith(label) ? r.error!.slice(label.length) : r.error! }, opts);
    }).join("\n\n") + "\n");
  }
  return results.every((r) => r.ok) ? 0 : 1;
}
