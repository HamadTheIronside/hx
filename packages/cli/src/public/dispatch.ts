// Public module dispatch: discover the selected hosts, validate everywhere, confirm writes once,
// send each request exactly once. A lost write response is reported as uncertain, never retried.
import { buildRequest, parseOpArgs, type BuiltRequest, type Top } from "../args.ts";
import { jsonValue } from "../call-result.ts";
import { discover } from "../discovery.ts";
import { format, inline, table, type FormatOpts } from "../format.ts";
import { enableHint, isOfficialPlugin } from "../plugin-names.ts";
import { parseOperations } from "../spec.ts";
import { parseSse } from "../sse.ts";
import { HxError } from "../tailnet-inventory.ts";
import { fetchDirect } from "../tailnet-transport.ts";
import type { Deps, NodeInfo, Operation } from "../types.ts";
import { describeSchema } from "../validate.ts";

export const CALL_TIMEOUT_MS = 240_000;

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

export function selectTargets(nodes: NodeInfo[], module: string, action: string, selector: string | undefined, deps: Deps): Target[] {
  const ready = nodes.filter((n) => n.doc && n.baseUrl);
  const serving = ready.flatMap((node) => operationsOf(node).filter((op) => op.module === module && op.action === action).map((op) => ({ node, op })));
  if (!serving.length) {
    const known = ready.some((node) => operationsOf(node).some((op) => op.module === module));
    const where = selector && selector !== "all" ? ` on @${nodes[0]!.peer.name}` : "";
    if (!known && where && isOfficialPlugin(module)) throw new HxError(`@${nodes[0]!.peer.name}: ${enableHint(module)}`, 2);
    throw new HxError(known ? `module "${module}" has no action "${action}"${where}` : `unknown module "${module}"${where}`, 2);
  }
  if (selector === "all") {
    for (const n of nodes) if (!n.peer.self && n.status !== "ok") deps.err(`hx: @${n.peer.name}: ${statusText(n)}, skipped\n`);
    return serving;
  }
  if (!selector && serving.length > 1) {
    throw new HxError(`"${module} ${action}" runs on ${serving.map((t) => "@" + t.node.peer.name).join(", ")}; choose @node or @all`, 2);
  }
  return serving;
}

export function operationHelp(op: Operation, nodes: string[]): string {
  const lines = [`hx ${op.module} ${op.action}  ${op.summary}`, "",
    `usage: hx [@node|@all] ${op.module} ${op.action}${op.flags.filter((f) => f.required).map((f) => ` --${f.name} <${f.schema.type ?? "value"}>`).join("")} [flags]`];
  if (nodes.length) lines.push(`nodes: ${nodes.join(", ")}`);
  if (!op.readOnly) lines.push(`changes state: asks for confirmation, or pass --yes${op.confirm ? " (sends confirm: true)" : ""}`);
  lines.push(op.stream ? "streams events until the host closes the stream or Ctrl-C" : "output: readable text; --json prints the response as JSON");
  const rows = op.flags.map((f) => [`--${f.name}`, describeSchema(f.schema) + (f.required ? " (required)" : ""), f.description]);
  if (op.rawBody) rows.push(["--body", "json" + (op.rawBody.required ? " (required)" : ""), "request body as JSON"]);
  if (rows.length) lines.push("", "flags:", table(["", "", ""], rows).split("\n").slice(1).map((l) => "  " + l).join("\n"));
  return lines.join("\n") + "\n";
}

/** `hx @node`, `hx [@node] <module>`: what the selected hosts serve. */
export async function listCommands(top: Top, deps: Deps): Promise<number> {
  const [module] = top.rest;
  const nodes = (await hostsFor(deps, top.selector ?? "all")).filter((n) => n.doc);
  const rows = nodes.flatMap((node) => operationsOf(node).filter((op) => !module || op.module === module).map((op) => ({ node: node.peer.name, op })));
  if (module && !rows.length) throw new HxError(`unknown module "${module}"`, 2);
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
  deps.out(sorted.length ? table(["MODULE", "ACTION", "NODES", "SUMMARY"], sorted.map(({ op, nodes }) => [op.module, op.action, nodes.join(","),
    op.summary + (op.readOnly ? "" : "  [changes state]") + (op.stream ? "  [stream]" : "")])) + "\n" : "no modules served\n");
  return 0;
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    if (typeof j?.error === "string") return j.error;
  } catch { /* plain text */ }
  return text.trim().slice(0, 300) || res.statusText || "request failed";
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
    throw new HxError(`@${node.peer.name}: ${(e as Error).message}`);
  }
  if (!res.ok) {
    const error = `${await errorText(res)} (HTTP ${res.status})`;
    if (write && !refused(res.status)) return { ...uncertain(error), status: res.status };
    return { ok: false, status: res.status, error: `${label}: ${error}` };
  }
  let text: string;
  try { text = await res.text(); } catch (e) {
    if (write) return { ...uncertain(`response lost: ${(e as Error).message}`), status: res.status };
    throw new HxError(`@${node.peer.name}: ${(e as Error).message}`);
  }
  if (!text) return { ok: true, status: res.status, data: { ok: true } };
  try { return { ok: true, status: res.status, data: JSON.parse(text) }; }
  catch { return { ok: true, status: res.status, data: text }; }
}

async function stream({ node, op }: Target, req: BuiltRequest, deps: Deps, write: (data: string) => void): Promise<Outcome> {
  try {
    const res = await fetchDirect(deps, node.baseUrl!, route(req), { method: op.method, headers: { accept: "text/event-stream" }, signal: deps.signal });
    if (!res.ok) return { ok: false, status: res.status, error: `@${node.peer.name}: ${await errorText(res)} (HTTP ${res.status})` };
    if (res.body) for await (const event of parseSse(res.body)) write(event.data);
    return { ok: true, status: res.status };
  } catch (e) {
    if (deps.signal.aborted) return { ok: true, status: 0 };
    return { ok: false, status: 0, error: `@${node.peer.name}: ${(e as Error).message}` };
  }
}

async function confirmWrites(targets: Target[], module: string, action: string, top: Top, deps: Deps): Promise<boolean> {
  if (top.globals.yes || targets.every((t) => t.op.readOnly)) return true;
  const names = targets.filter((t) => !t.op.readOnly).map((t) => "@" + t.node.peer.name).join(", ");
  if (!(deps.tty.stdin && deps.tty.stderr)) throw new HxError(`"${module} ${action}" changes state on ${names}; pass --yes to confirm`, 2);
  return deps.prompt(`${module} ${action} changes state on ${names}. Continue? [y/N] `);
}

/** `hx [@node|@all] <module> <action> [flags]`. */
export async function runModule(top: Top, deps: Deps): Promise<number> {
  const [module, action, ...flags] = top.rest;
  if (!module) throw new HxError("usage: hx [@node|@all] <module> <action> [flags]", 2);
  if (top.passthrough) throw new HxError(`${module} does not take arguments after --`, 2);
  if (!action) return listCommands(top, deps);
  const nodes = await hostsFor(deps, top.selector);
  const targets = selectTargets(nodes, module, action, top.selector, deps);
  if (top.globals.help) {
    deps.out(operationHelp(targets[0]!.op, targets.map((t) => t.node.peer.name)));
    return 0;
  }
  const built: { target: Target; req: BuiltRequest }[] = [];
  const problems = new Set<string>();
  for (const target of targets) {
    const { req, errors } = buildRequest(target.op, parseOpArgs(target.op, flags), !target.op.readOnly);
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
    const results = await Promise.all(built.map(({ target, req }) => stream(target, req, deps, (data) => {
      const name = target.node.peer.name;
      if (top.globals.json) {
        let value: unknown = data;
        try { value = JSON.parse(data); } catch { /* plain text event */ }
        deps.out(JSON.stringify(fan ? { node: name, data: value } : value) + "\n");
        return;
      }
      let line = data;
      try { line = inline(JSON.parse(data), opts); } catch { /* plain text event */ }
      deps.out((fan ? `[${name}] ` : "") + line + "\n");
    })));
    for (const r of results) if (!r.ok) deps.err(`hx: ${r.error}\n`);
    return results.every((r) => r.ok) ? 0 : 1;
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
    built.forEach((b, i) => {
      const r = results[i]!;
      deps.out(`== ${b.target.node.peer.name} ==\n${r.ok ? format(r.data, b.target.op.response, opts) : "error: " + r.error}\n\n`);
    });
  }
  return results.every((r) => r.ok) ? 0 : 1;
}
