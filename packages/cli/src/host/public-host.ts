// `hx host [--config <file>]` in the public build: official plugins enabled by name (default: the read-only
// preset) plus trusted local modules,
// on this node's Tailscale address behind the whois gate (owner login only). No fleet routes or site values.
import { HxError } from "../discovery.ts";
import type { Deps } from "../types.ts";
import { enablePlugins, loadHostConfig, type LoadedConfig } from "./config.ts";
import { abortableSleep, createCoreApp, followAddress, guardBrowser, HOST_PORT, logged, type HostIO } from "./core.ts";
import { createGate } from "./gate.ts";
import { socketLocalApi } from "./localapi.ts";
import { catalogStatus, disabledRoutes, readOnlyPreset } from "./plugins.ts";

/** `hx host [--config <file>] [--check-config]`: without a config, the read-only preset. */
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

function presetConfig(): LoadedConfig {
  const origins = new Map();
  const plugins = readOnlyPreset();
  return { procedures: enablePlugins([], origins, plugins), origins, plugins, local: 0 };
}

/** Plain Bun.serve with the light host's limits: small bodies, no long-running routes. */
export function publicHostIO(deps: Deps): HostIO {
  return {
    localapi: socketLocalApi(),
    serve: ({ hostname, port, fetch }) => {
      const server = Bun.serve({ hostname, port, idleTimeout: 45, maxRequestBodySize: 32 * 1024, fetch: (request, srv) =>
        URL.parse(request.url) ? fetch(request, srv) : Response.json({ error: "Invalid request URL" }, { status: 400 }) });
      return { port: server.port ?? port, stop: () => void server.stop(true) };
    },
    sleep: abortableSleep,
    now: deps.now,
    log: (line) => deps.out(`${line}\n`),
  };
}

export async function publicHostCommand(deps: Deps, options: { config?: string; check: boolean }, io: HostIO = publicHostIO(deps)): Promise<number> {
  if (deps.platform !== "linux") throw new HxError("hx host runs on Linux only", 2);
  const loaded = options.config ? await loadHostConfig(options.config, []) : presetConfig();
  const operatorOnly = loaded.procedures.find(p => p.operatorOnly);
  if (operatorOnly) throw new HxError(`host config ${options.config}: ${operatorOnly.module}.${operatorOnly.action} is operator-only; the public host has no operator`, 2);
  if (options.check) {
    const plugins = loaded.plugins.length ? loaded.plugins.join(", ") : "none";
    deps.out(`Host config OK (${options.config ? "" : "read-only preset; "}plugins: ${plugins}; ${loaded.local} local procedures)\n`);
    return 0;
  }
  const port = Number(deps.env.HX_PORT) || HOST_PORT;
  const disabled = disabledRoutes(loaded.plugins);
  const plugins = catalogStatus(loaded.plugins, deps.version);
  return followAddress(io, deps.signal, where => {
    let bound = port;
    const app = createCoreApp({ node: where.node, version: deps.version, procedures: loaded.procedures, origins: loaded.origins, plugins, disabled,
      onError: (e) => io.log(`ERROR ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`) });
    const gate = createGate({ localapi: io.localapi, now: io.now, handle: app });
    const server = io.serve({ hostname: where.ip, port, fetch: logged(io, guardBrowser(where, () => bound, gate)) });
    bound = server.port;
    io.log(`hx host ${deps.version} for ${where.node} listening on ${where.ip}:${server.port}`);
    return { ip: where.ip, server };
  });
}
