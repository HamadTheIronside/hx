// `hx host [--config <file>]` in the public build, on Linux and macOS: official plugins enabled by name (default:
// the read-only preset this platform can run) plus trusted local plugins,
// on this node's Tailscale address (or the config's `listen` address) behind the whois gate (the owner, plus the
// config's allowedLogins). No fleet routes or site values.
// Secret-access procedures get a fresh whois on every call (node owner only, whatever allowedLogins says) and an
// append-only audit file ($XDG_STATE_HOME/hx/audit.jsonl, default ~/.local/state/hx/audit.jsonl). Operator-only
// procedures get the same fresh owner check and run their commands as the config's `operator` account. Local
// plugins may add raw routes (unadvertised, write ceiling), background work (`start`) and scheduled `jobs`, both
// stopped on shutdown.
import type { ProcedureContext } from "@hx-exec/sdk";
import { HxError } from "../discovery.ts";
import type { Deps } from "../types.ts";
import { enablePlugins, type LoadedConfig } from "./config.ts";
import { hostConfigPath, loadPublicConfig, readHostConfigFile } from "./config-file.ts";
import { abortableSleep, createCoreApp, followAddress, guardBrowser, HOST_PORT, IDLE_TIMEOUT_SECONDS, logged, MAX_BODY_BYTES, type HostIO } from "./core.ts";
import { lookupAccount, operatorExec, operatorIdentity } from "./operator-exec.ts";
import { operatorLifecycle } from "./operator-lifecycle.ts";
import { defaultAuditFile, fileAuditSink } from "./audit-sink.ts";
import { createGate } from "./gate.ts";
import { scheduleJobs } from "./job-scheduler.ts";
import { hostPeerUid } from "./peer-uid.ts";
import { hostLocalApi } from "./localapi.ts";
import { defaultGapFile } from "../../plugins/gap/io.ts";
import { HOST_CONFIG_SCHEMA } from "./config-schema.ts";
import type { AllowedLogins } from "./gate.ts";
import { catalogStatus, disabledRoutes, HOST_PLATFORMS, readOnlyPreset, type PluginSettings } from "./plugins.ts";

/** `hx host [--config <file>] [--check-config]`: without either a flag or a default file, the read-only preset. */
export function publicHostOptions(args: string[]) {
  let config: string | undefined;
  let check = false;
  const usage = () => new HxError("usage: hx host [--config <file>] [--check-config]", 2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--check-config" && !check) check = true;
    else if (args[i] === "--config" && config === undefined) {
      config = args[++i];
      if (!config || config.startsWith("-")) throw usage();
    } else throw usage();
  }
  return { ...(config ? { config } : {}), check };
}

function presetConfig(settings: Partial<PluginSettings>, platform: string): LoadedConfig {
  const origins = new Map();
  const plugins = readOnlyPreset(undefined, platform);
  return { procedures: enablePlugins([], origins, plugins, { settings, platform }), origins, plugins, local: 0, allowedLogins: {}, routes: [], starts: [], jobs: [], schemaVersion: HOST_CONFIG_SCHEMA };
}

/** `; allowed: a@x (read), tag:ci (read)` when the config admits callers besides the owner. */
export function allowedSummary(allowed: AllowedLogins): string {
  const entries = Object.entries(allowed);
  return entries.length ? `; allowed: ${entries.map(([name, entry]) => `${name} (${typeof entry === "string" ? entry : `${entry.ceiling}: ${entry.plugins.join(" ")}`})`).join(", ")}` : "";
}

/** What the public host supplies to plugins: paths under this user's home and XDG state directory. */
const publicSettings = (deps: Deps): Partial<PluginSettings> => ({ gap: { file: defaultGapFile(deps.env, deps.homedir) },
  audit: { file: defaultAuditFile(deps.env, deps.homedir) } });

/** Plain Bun.serve with the light host's limits (small bodies, 45 s idle) unless a procedure or route sets its own. */
export function publicHostIO(deps: Deps): HostIO {
  return {
    clientTransportConfigured: Boolean(deps.env.HX_TAILSCALE_STATUS_FILE || deps.env.HX_TAILNET_PROXY),
    localapi: hostLocalApi(deps.platform, deps.env),
    peerUid: hostPeerUid(deps.platform),
    hostUid: process.getuid?.(),
    serve: ({ hostname, port, maxBody, timeoutFor, fetch }) => {
      const server = Bun.serve({ hostname, port, idleTimeout: IDLE_TIMEOUT_SECONDS, maxRequestBodySize: maxBody ?? MAX_BODY_BYTES, fetch: (request, srv) => {
        const url = URL.parse(request.url);
        if (!url) return Response.json({ error: "Invalid request URL" }, { status: 400 });
        const timeout = timeoutFor?.(request.method, url.pathname);
        if (timeout !== undefined) srv.timeout(request, timeout);
        return fetch(request, srv);
      } });
      return { port: server.port ?? port, stop: () => void server.stop(true) };
    },
    sleep: abortableSleep,
    now: deps.now,
    log: (line) => deps.out(`${line}\n`),
  };
}

export async function resolveHostConfig(deps: Deps, explicit?: string) {
  if (explicit) return explicit;
  const path = hostConfigPath(deps);
  return await readHostConfigFile(path) ? path : undefined;
}

export function reportHostConfig(deps: Deps, explicit: string | undefined, config: string | undefined,
  loaded: Pick<LoadedConfig, "plugins" | "local" | "routes" | "operator" | "allowedLogins" | "listen">, preset: string) {
  const plugins = loaded.plugins.length ? loaded.plugins.join(", ") : "none";
  deps.out(`Host config OK (${explicit ? "" : config ? `${config}; ` : preset + "; "}plugins: ${plugins}; ${loaded.local} local procedures${loaded.routes.length ? `; ${loaded.routes.length} routes` : ""}${loaded.operator ? `; operator: ${loaded.operator.user}` : ""}${allowedSummary(loaded.allowedLogins)}${loaded.listen ? `; listen: ${loaded.listen}` : ""})\n`);
}

export async function publicHostCommand(deps: Deps, options: { config?: string; check: boolean }, io: HostIO = publicHostIO(deps)): Promise<number> {
  if (!HOST_PLATFORMS.includes(deps.platform)) throw new HxError("hx host runs on Linux and macOS", 2);
  const settings = publicSettings(deps);
  const config = await resolveHostConfig(deps, options.config);
  const loaded = config ? await loadPublicConfig(config, { settings, platform: deps.platform }) : presetConfig(settings, deps.platform);
  if (options.check) {
    reportHostConfig(deps, options.config, config, loaded, "read-only preset");
    return 0;
  }
  const port = Number(deps.env.HX_PORT) || HOST_PORT;
  const operations = operatorLifecycle(deps.signal);
  let procedures = loaded.procedures;
  let operatorUid: number | undefined;
  if (loaded.operator) {
    const { home } = loaded.operator;
    const account = lookupAccount(loaded.operator.user, deps.platform);
    const identity = operatorIdentity(loaded.operator, account, process.getuid?.(), deps.platform);
    operatorUid = account?.uid;
    const exec = operatorExec(home, identity);
    const runOperator: NonNullable<ProcedureContext["runOperator"]> = work =>
      operations.run(() => new Error("Operator unavailable"), signal => work({ home, now: deps.now(), signal, exec }));
    procedures = procedures.map(p => p.operatorOnly ? { ...p, handler: ctx => p.handler({ ...ctx, runOperator }) } : p);
  }
  // A local plugin may serve an official name; the catalog then counts it as enabled.
  const serving = [...new Set([...loaded.plugins, ...loaded.procedures.map(p => p.module)])];
  const disabled = disabledRoutes(serving, undefined, deps.platform);
  const plugins = catalogStatus(serving, deps.version);
  let node = "";
  // Procedures read `ctx.audit`; gate refusals on secret-access routes land in the same file.
  const audit = fileAuditSink(defaultAuditFile(deps.env, deps.homedir), () => node, io.now, io.log);
  const onError = (e: unknown) => io.log(`ERROR ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  // Background work stops with the host, also when listening fails.
  const stop = new AbortController();
  const background = AbortSignal.any([deps.signal, stop.signal]);
  const started = loaded.starts.map(start => Promise.resolve().then(() => start(background)).catch(onError));
  const jobs = scheduleJobs(loaded.jobs, io, background, io.log);
  procedures = procedures.map(p => p.module === "jobs" ? { ...p, handler: ctx => p.handler({ ...ctx, pluginJobs: jobs }) } : p);
  return followAddress(io, deps.signal, where => {
    let bound = port;
    node = where.node;
    const app = createCoreApp({ node: where.node, version: deps.version, procedures, routes: loaded.routes, origins: loaded.origins, plugins, disabled, audit, onError });
    const gate = createGate({ localapi: io.localapi, now: io.now, handle: app, allowedLogins: loaded.allowedLogins,
      ...(io.peerUid ? { peerUid: io.peerUid } : {}), ...(io.hostUid !== undefined ? { hostUid: io.hostUid } : {}),
      ...(operatorUid !== undefined ? { operatorUid } : {}),
      fresh: url => app.freshPaths.has(url.pathname),
      onRefused: (url, peer, status, error) => audit({ procedure: `${url.pathname}`, peer, outcome: "refused", reason: `${error} (HTTP ${status})` })
        .catch(() => io.log(`ERROR audit: could not record a refusal on ${url.pathname}`)) });
    const server = io.serve({ hostname: loaded.listen ?? where.ip, port, maxBody: app.maxBody, timeoutFor: app.timeoutFor, fetch: logged(io, guardBrowser(where, () => bound, gate)) });
    bound = server.port;
    io.log(`hx host ${deps.version} for ${where.node} listening on ${loaded.listen ? `${loaded.listen}:${server.port} (tailnet ${where.ip})` : `${where.ip}:${server.port}`}`);
    return { ip: where.ip, server, ...(loaded.listen ? { fixed: true } : {}) };
  }).finally(async () => {
    stop.abort();
    await operations.shutdown();
    await Promise.all([...started, jobs.stopped()]);
  });
}
