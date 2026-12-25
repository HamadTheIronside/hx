// Public MCP over stdio: nodes, disk and the plugins hosts advertise. Remote shell access (run) is
// off unless the operator starts the server with --allow-run. Writes need confirm=true and are sent once.
// Secret-access writes (secrets set|rm) are left out unless the server starts with --allow-secrets-writes:
// read-only by default, so an agent never handles a secret value unless the owner chose that.
// --read-only serves no write tool and refuses one by name; --plugin / --exclude-plugin narrow the plugin
// tools (and the disk builtin, which follows the disk plugin). Filters hold for tools/list and tools/call.
import { assembleRequest, type BuiltRequest } from "../args.ts";
import { nodeResult } from "../call-result.ts";
import { returnsPicture } from "../picture.ts";
import { nodeReport } from "../nodes.ts";
import { runCaptured } from "../remote.ts";
import { isOfficialPlugin } from "../plugin-names.ts";
import { HxError, isGroup, selectPeer, tailscaleState } from "../tailnet-inventory.ts";
import type { Deps, Flag, NodeInfo, Operation, Schema } from "../types.ts";
import { validate } from "../validate.ts";
import { clip, DEFAULT_MAX_BYTES, MAX_BYTES_SCHEMA } from "./clip.ts";
import { callOnce, hostsFor, operationsOf, unreachable, type Outcome, type Target } from "./dispatch.ts";

type Obj = Record<string, unknown>;
type Id = number | string;
const PROTOCOL = "2025-11-25";
const MAX_NAME = 64 - "mcp__hx__".length;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === "string" || Number.isSafeInteger(v);
const PLUGIN_NAME = /^[a-z][a-z0-9]*$/;
const READ_ONLY_REFUSAL = "hx mcp is read-only; nothing was sent";
export const MCP_USAGE = "hx mcp [--allow-run] [--allow-secrets-writes] [--allow-files] | [--read-only] [--plugin <name>[,<name>...]]... [--exclude-plugin <name>[,<name>...]]...";

export const MCP_HELP = `  --allow-run              also serve run (Tailscale SSH, or a node's exec plugin); not with --read-only
  --allow-secrets-writes   also serve secrets writes (set, rm); not with --read-only
  --allow-files            also serve file uploads and downloads, which read and write files here; not with --read-only
  --read-only              serve read-only tools only; a write tool called by name is refused, nothing is sent
  --plugin a,b             serve only these plugins' tools (repeatable); disk follows the disk plugin
  --exclude-plugin a,b     never serve these plugins' tools (repeatable)
  nodes is always served. A filtered tool is an unknown tool, also when called by name.
`;

export interface PublicMcpOptions {
  allowRun: boolean;
  /** Serve secret-access writes (secrets set|rm). */
  allowSecretWrites?: boolean;
  /** Serve file transfers: tools that read and write paths on this computer. */
  allowFiles?: boolean;
  login: (node: string) => string;
  /** Serve and accept read-only tools only; never run. */
  readOnly?: boolean;
  /** Only these plugin names (undefined: every plugin). */
  plugins?: string[];
  /** Never these plugin names. */
  excludePlugins?: string[];
}

/** Parses the flags after `hx mcp`. Usage errors throw HxError with exit code 2. */
export function parseMcpFlags(args: string[]): { allowRun: boolean; allowSecretWrites: boolean; allowFiles: boolean; readOnly: boolean; plugins?: string[]; excludePlugins: string[] } {
  const fail = (why: string): never => { throw new HxError(`${why}\nusage: ${MCP_USAGE}`, 2); };
  let allowRun = false, allowSecretWrites = false, allowFiles = false, readOnly = false;
  let plugins: string[] | undefined;
  const excludePlugins: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--allow-run" || arg === "--allow-secrets-writes" || arg === "--allow-files" || arg === "--read-only") {
      if (arg === "--allow-run" ? allowRun : arg === "--read-only" ? readOnly : arg === "--allow-files" ? allowFiles : allowSecretWrites) fail(`${arg} given twice`);
      if (arg === "--allow-run") allowRun = true; else if (arg === "--read-only") readOnly = true;
      else if (arg === "--allow-files") allowFiles = true; else allowSecretWrites = true;
      continue;
    }
    const flag = ["--plugin", "--exclude-plugin"].find((f) => arg === f || arg.startsWith(`${f}=`));
    if (!flag) fail(`unknown argument ${JSON.stringify(arg)}`);
    const raw = arg === flag ? args[++i] : arg.slice(flag!.length + 1);
    if (raw === undefined || raw === "") fail(`${flag} needs a plugin name`);
    const list = flag === "--plugin" ? (plugins ??= []) : excludePlugins;
    for (const name of raw!.split(",")) {
      if (!PLUGIN_NAME.test(name)) fail(`invalid plugin name ${JSON.stringify(name)} for ${flag}: use a lowercase letter, then lowercase letters or digits`);
      if (list.includes(name)) fail(`${flag} ${name} given twice`);
      list.push(name);
    }
  }
  if (allowRun && readOnly) fail("--read-only and --allow-run cannot be combined");
  if (allowSecretWrites && readOnly) fail("--read-only and --allow-secrets-writes cannot be combined");
  if (allowFiles && readOnly) fail("--read-only and --allow-files cannot be combined");
  const both = plugins?.find((name) => excludePlugins.includes(name));
  if (both) fail(`${both} is both included and excluded`);
  return { allowRun, allowSecretWrites, allowFiles, readOnly, ...(plugins ? { plugins } : {}), excludePlugins };
}

/** One line for initialize.instructions describing active filters, or undefined when none are set. */
function filterNote(opts: PublicMcpOptions): string | undefined {
  const parts = [
    ...(opts.readOnly ? ["read-only (write tools and run are not served)"] : []),
    ...(opts.plugins ? [`plugins limited to ${opts.plugins.join(", ")}`] : []),
    ...(opts.excludePlugins?.length ? [`plugins excluded: ${opts.excludePlugins.join(", ")}`] : []),
  ];
  return parts.length ? `hx mcp filters: ${parts.join("; ")}.` : undefined;
}

const CONFIRM = { type: "boolean", const: true, description: "Set true to declare intent to change state." };

interface Tool { name: string; description: string; inputSchema: Schema; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }
const tool = (name: string, description: string, properties: Record<string, Schema>, required: string[], readOnly: boolean): Tool => ({
  name, description: readOnly ? description : `${description} Changes state; pass confirm=true. hx sends it once and never retries a lost response.`,
  inputSchema: { type: "object", properties: { ...properties, max_bytes: MAX_BYTES_SCHEMA }, ...(required.length ? { required } : {}), additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
});

interface Answer { value: unknown; isError: boolean; picture?: Outcome["picture"] }
const result = (value: unknown, isError = false): Answer => ({ value, isError });

function render({ value, isError, picture }: Answer, maxBytes: number): Obj {
  // Image content is not clipped to max_bytes: a cut picture is no picture. readPicture bounds it.
  if (picture) {
    const image = { mimeType: picture.type, data: picture.bytes.toString("base64") };
    return { content: [{ type: "text", text: `Image (${picture.type})` }, { type: "image", ...image }], structuredContent: { mimeType: picture.type, bytes: picture.bytes.length } };
  }
  const { value: kept, text } = clip(value, maxBytes);
  const structured = typeof kept === "string" ? { [isError ? "error" : "text"]: kept } : isObj(kept) ? kept : { data: kept };
  return { content: [{ type: "text", text }], structuredContent: structured, ...(isError ? { isError: true } : {}) };
}

const toolName = (op: Operation) => `${op.module}_${op.action}`.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, MAX_NAME);

function argumentFlags(op: Operation): Map<string, Flag> {
  const fields = new Map<string, Flag>();
  for (const f of op.flags) {
    if ((!op.readOnly || op.confirm) && f.in === "body" && f.prop === "confirm") continue;
    let name = f.name;
    if (["node", "confirm", "body", "max_bytes"].includes(name) || fields.has(name)) name = `${f.in}-${name}`;
    fields.set(name, f);
  }
  return fields;
}

interface PluginTool { tool: Tool; targets: Target[] }
/** A write for --read-only: not marked read-only, or read-only but asking for confirm. */
const isWrite = (op: Operation) => !op.readOnly || op.confirm;
/** node "all" is for reads every node may answer: never a write, never secrets (as the CLI's @all). */
const fansOut = ({ targets }: PluginTool) => targets.every(({ op }) => !isWrite(op) && op.access !== "secret" && !op.upload && !op.download && !returnsPicture(op));
type PluginFilter = (module: string) => boolean;

function pluginTools(nodes: NodeInfo[], served: PluginFilter, allowSecretWrites = false, allowFiles = false): Map<string, PluginTool> {
  const tools = new Map<string, PluginTool>();
  for (const node of nodes) for (const op of operationsOf(node)) {
    if (op.stream || !served(op.module) || ((op.upload || op.download) && !allowFiles) || (op.access === "secret" && !op.readOnly && !allowSecretWrites)) continue;
    const name = toolName(op);
    const entry = tools.get(name);
    if (entry) { if (entry.targets[0]!.op.id === op.id) entry.targets.push({ node, op }); continue; }
    tools.set(name, { tool: tool(name, "", {}, [], op.readOnly), targets: [{ node, op }] });
  }
  for (const [name, entry] of tools) {
    const { op } = entry.targets[0]!;
    const all = fansOut(entry);
    const properties: Record<string, Schema> = { node: { type: "string", enum: [...entry.targets.map((t) => t.node.peer.name), ...(all ? ["all"] : [])],
      description: `Tailnet node name (without @)${all ? ', or "all" to read every node that serves this' : ""}.` } };
    const required = ["node"];
    for (const [field, f] of argumentFlags(op)) {
      properties[field] = { ...f.schema, ...(f.description ? { description: f.description } : {}) };
      if (f.required) required.push(field);
    }
    if (op.rawBody) { properties.body = op.rawBody.schema; if (op.rawBody.required) required.push("body"); }
    if (!op.readOnly) { properties.confirm = CONFIRM; required.push("confirm"); }
    const files = op.upload ? " Reads a file on this computer." : op.download ? " Writes a new file on this computer." : "";
    entry.tool = tool(name, `${op.summary || `${op.module} ${op.action}`}${files}`, properties, required, op.readOnly);
  }
  return tools;
}

const builtins = (allowRun: boolean, disk: boolean): Tool[] => [
  tool("nodes", "List tailnet nodes, hx host status, versions and plugins.", {}, [], true),
  ...!disk ? [] : [tool("disk", "Disk usage of one node or all of them (their disk plugin).", { node: { type: "string", description: 'Tailnet node name (without @), or "all".' }, all: { type: "boolean", description: "Include pseudo filesystems." } }, ["node"], true)],
  ...(allowRun ? [tool("run", "Run a command as the configured login over Tailscale SSH, or through the node's hx host (exec plugin, its own account) where Tailscale SSH is unavailable.", {
    node: { type: "string", description: "Tailnet node name (without @)." },
    command: { type: "array", items: { type: "string" }, minItems: 1, description: "argv; quoted for the remote shell." },
    confirm: CONFIRM,
  }, ["node", "command", "confirm"], false)] : []),
];

/** The request these arguments make of one node's operation, or why they do not fit it. */
function requestFor(op: Operation, args: Obj): BuiltRequest | string {
  const fields = argumentFlags(op);
  const known = new Set(["node", "confirm", ...(op.rawBody ? ["body"] : []), ...fields.keys()]);
  const unknown = Object.keys(args).find((k) => !known.has(k));
  if (unknown) return `unknown argument ${unknown}`;
  const typed = new Map<Flag, unknown>();
  const errors: string[] = [];
  for (const [field, f] of fields) {
    if (args[field] === undefined) { if (f.required) errors.push(`${field} is required`); continue; }
    errors.push(...validate(args[field], f.schema, field));
    typed.set(f, args[field]);
  }
  return errors.length ? errors.join("; ") : assembleRequest(op, typed, args.body, !op.readOnly);
}

async function send(target: Target, args: Obj, deps: Deps): Promise<Outcome> {
  const req = requestFor(target.op, args);
  return typeof req === "string" ? { ok: false, status: 0, error: req } : callOnce(target, req, deps);
}

/** One read on every serving node. Every node is reported, the unreachable ones too; an error only if none answered. */
async function readAll({ targets }: PluginTool, args: Obj, nodes: NodeInfo[], deps: Deps): Promise<Answer> {
  const replies = await Promise.all(targets.map(async (t) => [t.node.peer.name, nodeResult(await send(t, args, deps))] as const));
  const down = (await unreachable(nodes, targets[0]!.op.module, targets[0]!.op.action, "all", deps))
    .map((d) => [d.name, { ok: false, status: 0, error: d.error, ...(d.skipped ? { skipped: true } : {}) }] as const);
  return result(Object.fromEntries([...replies, ...down]), !replies.some(([, r]) => r.ok));
}

async function callPlugin(entry: PluginTool, args: Obj, nodes: NodeInfo[], deps: Deps, readOnly: boolean): Promise<Answer> {
  if (readOnly && entry.targets.some((t) => isWrite(t.op))) return result(READ_ONLY_REFUSAL, true);
  if (args.node === "all" && fansOut(entry)) return readAll(entry, args, nodes, deps);
  const target = entry.targets.find((t) => t.node.peer.name === args.node);
  if (!target) return result(`node must be one of ${entry.targets.map((t) => t.node.peer.name).join(", ")}`, true);
  if (!target.op.readOnly && args.confirm !== true) return result("confirm=true is required; nothing was sent", true);
  const outcome = await send(target, args, deps);
  return outcome.ok ? { ...result(outcome.data), ...(outcome.picture ? { picture: outcome.picture } : {}) } : result({ error: outcome.error, ...(outcome.uncertain ? { outcome: "uncertain" } : {}) }, true);
}

export function createPublicMcpSession(deps: Deps, send: (msg: Obj) => void | Promise<void>, opts: PublicMcpOptions) {
  const active = new Map<Id, AbortController>();
  const readOnly = opts.readOnly === true;
  const allowRun = opts.allowRun && !readOnly;
  const allowSecretWrites = opts.allowSecretWrites === true && !readOnly;
  const allowFiles = opts.allowFiles === true && !readOnly;
  const served: PluginFilter = (module) => (!opts.plugins || opts.plugins.includes(module)) && !opts.excludePlugins?.includes(module);
  const instructions = filterNote(opts);
  let warned = false;
  // Once per session, after discovery: names that are neither official plugins nor served anywhere are likely typos.
  const warnUnknown = (nodes: NodeInfo[]) => {
    if (warned) return;
    warned = true;
    const seen = new Set(nodes.flatMap((n) => operationsOf(n).map((op) => op.module)));
    const odd = [...opts.plugins ?? [], ...opts.excludePlugins ?? []].filter((name) => !isOfficialPlugin(name) && !seen.has(name));
    if (odd.length) deps.err(`hx: warning: no node serves ${odd.join(", ")} and ${odd.length === 1 ? "it is not an official plugin" : "they are not official plugins"}\n`);
  };
  let phase: "new" | "initializing" | "ready" = "new";
  const reply = (id: Id, value: Obj) => send({ jsonrpc: "2.0", id, result: value });
  const error = (id: Id | null, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function call(name: string, args: Obj, callDeps: Deps): Promise<Answer> {
    // One named node is all a call has to probe; "all" (or a missing name) takes the fleet.
    const named = typeof args.node === "string" && args.node !== "" && args.node !== "all" ? args.node : undefined;
    if (named && isGroup(named)) return result('node takes one node name or "all"', true);
    const toolsOn = async (selector: string) => {
      const nodes = await hostsFor(callDeps, selector);
      return { nodes, tools: pluginTools(nodes, served, allowSecretWrites, allowFiles) };
    };
    if (name === "nodes") return result(nodeReport(await hostsFor(callDeps, "all")).data);
    if (name === "run") {
      if (readOnly) return result(READ_ONLY_REFUSAL, true);
      if (!allowRun) return result("run is disabled; start the server with hx mcp --allow-run", true);
      if (args.confirm !== true) return result("confirm=true is required; nothing was run", true);
      const command = args.command;
      if (typeof args.node !== "string" || !Array.isArray(command) || !command.length || !command.every((c) => typeof c === "string")) return result("node and command are required", true);
      const peer = selectPeer((await tailscaleState(callDeps)).peers, args.node, (p) => p);
      if (!peer.online) return result(`@${peer.name} is offline`, true);
      const r = await runCaptured(peer, command as string[], callDeps, opts.login(peer.name));
      return result({ exitCode: r.code, stdout: r.stdout, stderr: r.stderr, transport: r.transport, ...(r.user ? { user: r.user } : {}), ...(r.error ? { error: r.error } : {}) }, r.code !== 0);
    }
    if (name === "disk" && served("disk")) {
      if (typeof args.node !== "string" || !args.node) return result("node is required", true);
      const { nodes, tools } = await toolsOn(args.node);
      const entry = tools.get("disk_usage");
      if (!entry) return result(named ? `@${named} does not serve the disk plugin` : "no reachable node serves the disk plugin", true);
      return callPlugin(entry, { node: named ? nodes[0]!.peer.name : "all", ...(args.all === true ? { all: true } : {}) }, nodes, callDeps, readOnly);
    }
    let { nodes, tools } = await toolsOn(named ?? "all");
    let node = args.node;
    if (named) {
      if (tools.has(name)) node = nodes[0]!.peer.name;
      // Not on that node: look at the fleet, so the error can say which nodes do serve it.
      else ({ nodes, tools } = await toolsOn("all"));
    }
    const entry = tools.get(name);
    if (!entry) return result(`unknown tool ${name}`, true);
    return callPlugin(entry, node === undefined ? args : { ...args, node }, nodes, callDeps, readOnly);
  }

  async function receive(line: string): Promise<void> {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { return error(null, -32700, "Parse error"); }
    if (!isObj(msg) || msg.jsonrpc !== "2.0") return error(null, -32600, "Invalid request");
    const { id, method, params } = msg;
    if (typeof method !== "string") return error(null, -32600, "Invalid request");
    if (id === undefined) {
      if (method === "notifications/initialized" && phase === "initializing") phase = "ready";
      if (method === "notifications/cancelled" && isObj(params) && isId(params.requestId)) active.get(params.requestId)?.abort();
      return;
    }
    if (!isId(id)) return error(null, -32600, "Invalid request ID");
    if (params !== undefined && !isObj(params)) return error(id, -32602, "Invalid params");
    if (method === "ping") return reply(id, {});
    if (method === "initialize") {
      if (phase !== "new") return error(id, -32600, "Already initialized");
      if (typeof params?.protocolVersion !== "string") return error(id, -32602, "Missing protocolVersion");
      phase = "initializing";
      return reply(id, { protocolVersion: params.protocolVersion === "2025-06-18" ? "2025-06-18" : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "hx", version: deps.version }, ...(instructions ? { instructions } : {}) });
    }
    if (phase !== "ready") return error(id, -32002, "Server not initialized");
    if (method === "tools/list") {
      try {
        const nodes = await hostsFor(deps, "all");
        warnUnknown(nodes);
        const modules = [...pluginTools(nodes, served, allowSecretWrites, allowFiles).values()].filter((m) => !readOnly || !m.targets.some((t) => isWrite(t.op))).map((m) => m.tool);
        const fixed = builtins(allowRun, served("disk"));
        return reply(id, { tools: [...fixed, ...modules.filter((m) => !fixed.some((b) => b.name === m.name))] });
      } catch (e) { return error(id, -32603, e instanceof Error ? e.message : "Discovery failed"); }
    }
    if (method === "tools/call") {
      if (typeof params?.name !== "string" || (params.arguments !== undefined && !isObj(params.arguments))) return error(id, -32602, "Expected a tool name and an arguments object");
      if (active.has(id)) return error(id, -32600, "Duplicate active request ID");
      const cancellation = new AbortController();
      active.set(id, cancellation);
      const callDeps: Deps = { ...deps, signal: AbortSignal.any([deps.signal, cancellation.signal]), tty: { stdin: false, stdout: false, stderr: false } };
      const { max_bytes: maxBytes = DEFAULT_MAX_BYTES, ...args } = (params.arguments ?? {}) as Obj;
      const badSize = validate(maxBytes, MAX_BYTES_SCHEMA, "max_bytes");
      let answer: Answer;
      try { answer = badSize.length ? result(badSize.join("; "), true) : await call(params.name, args, callDeps); }
      catch (e) { answer = result(e instanceof Error ? e.message : "Tool failed", true); }
      finally { active.delete(id); }
      if (!cancellation.signal.aborted) return reply(id, render(answer, badSize.length ? DEFAULT_MAX_BYTES : maxBytes as number));
      return;
    }
    return error(id, -32601, "Method not found");
  }
  return { receive, close: () => { for (const c of active.values()) c.abort(); } };
}

export async function publicMcp(deps: Deps, opts: PublicMcpOptions): Promise<number> {
  const stdio = deps.mcpStdio;
  if (!stdio) throw new HxError("MCP requires a stdio transport");
  let written = Promise.resolve();
  const session = createPublicMcpSession({ ...deps, out: deps.err }, (msg) => {
    written = written.then(() => stdio.write(JSON.stringify(msg) + "\n"));
    return written;
  }, opts);
  const pending = new Set<Promise<void>>();
  const decoder = new TextDecoder();
  let rest = "";
  const handle = (line: string) => {
    const work = session.receive(line.replace(/\r$/, "")).finally(() => pending.delete(work));
    pending.add(work);
  };
  try {
    for await (const chunk of stdio.read()) {
      if (deps.signal.aborted) break;
      const text = rest + decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      rest = lines.pop()!;
      for (const line of lines) handle(line);
    }
    rest += decoder.decode();
    if (rest) handle(rest);
    await Promise.all(pending);
    await written;
    return 0;
  } finally {
    session.close();
  }
}
