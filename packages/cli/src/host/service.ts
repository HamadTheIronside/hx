// The boot service that runs `hx host` (systemd, non-NixOS Linux; a launchd agent on macOS), and restarting it after
// the binary changed.
import { SYSTEM_BIN } from "../install.ts";
import { SYSTEM_HOST_CONFIG } from "./config-file.ts";
import { shQuote } from "../remote.ts";
import type { Deps } from "../types.ts";
import { bootAgent, restartAgent } from "./launchd.ts";

export const HOST_SERVICE = "hx-host";
export const UNIT_PATH = `/etc/systemd/system/${HOST_SERVICE}.service`;

export function unitText(bin: string = SYSTEM_BIN): string {
  return `[Unit]
Description=hx host: machine plugins for the tailnet
After=network-online.target tailscaled.service
Wants=tailscaled.service

[Service]
ExecStart=${bin} host
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

/** One shell command that writes `text` to `path` atomically (run as root). */
export function writeFileCommand(path: string, text: string): string[] {
  const tmp = `${path}.new`;
  return ["sh", "-c", `printf %s ${shQuote(text)} > ${shQuote(tmp)} && mv -f ${shQuote(tmp)} ${shQuote(path)}`];
}

/** For a shell on the node (over ssh as root): restart the service when it is installed. */
export const RESTART_IF_INSTALLED = `if systemctl is-enabled --quiet ${HOST_SERVICE} 2>/dev/null; then systemctl restart ${HOST_SERVICE}; fi`;

/** The words of an ExecStart line, undoing the quoting `hx host install` applies. */
const execWords = (line: string) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)]
  .map(([, quoted, plain]) => (quoted?.replace(/\\(.)/g, "$1") ?? plain!).replace(/%%/g, "%").replace(/\$\$/g, "$"));

/** The hx host this machine starts at boot, as systemd has it: the program it runs and the config it reads. */
export async function bootService(deps: Deps): Promise<{ program: string; config: string } | undefined> {
  if (deps.platform === "darwin") return bootAgent(deps).catch(() => undefined);
  if (deps.platform !== "linux") return undefined;
  if ((await deps.exec(["systemctl", "is-enabled", "--quiet", HOST_SERVICE])).code !== 0) return undefined;
  const unit = (await deps.exec(["systemctl", "cat", `${HOST_SERVICE}.service`])).stdout;
  const words = execWords(unit.split("\n").findLast((l) => l.startsWith("ExecStart="))?.slice("ExecStart=".length) ?? "");
  const flag = words.indexOf("--config");
  // Without --config the service reads the system-wide file, as root or through its XDG_CONFIG_HOME.
  return { program: words[0] ?? "", config: (flag >= 0 && words[flag + 1]) || SYSTEM_HOST_CONFIG };
}

/**
 * Restart the host service when this machine runs it. Never throws: false means it is installed and still runs the
 * old code or config.
 */
export async function restartHostService(deps: Deps): Promise<boolean> {
  if (deps.platform === "darwin") return restartAgent(deps);
  if (deps.platform !== "linux") return true;
  if ((await deps.exec(["systemctl", "is-enabled", "--quiet", HOST_SERVICE])).code !== 0) return true;
  const argv = ["systemctl", "restart", HOST_SERVICE];
  const code = await deps.spawn(deps.isRoot ? argv : ["sudo", ...argv], { stdin: "inherit" });
  if (code === 0) deps.out(`restarted ${HOST_SERVICE}\n`);
  else deps.err(`hx: could not restart ${HOST_SERVICE} (exit ${code}); run: sudo systemctl restart ${HOST_SERVICE}\n`);
  return code === 0;
}
