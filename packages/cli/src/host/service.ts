// The boot service that runs `hx host` (systemd, non-NixOS Linux), and restarting it after the binary changed.
import { SYSTEM_BIN } from "../install.ts";
import { shQuote } from "../remote.ts";
import type { Deps } from "../types.ts";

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

/** After this device's binary was replaced: restart the host service when this machine runs it. Never fails the update. */
export async function restartHostService(deps: Deps): Promise<void> {
  if (deps.platform !== "linux") return;
  if ((await deps.exec(["systemctl", "is-enabled", "--quiet", HOST_SERVICE])).code !== 0) return;
  const argv = ["systemctl", "restart", HOST_SERVICE];
  const code = await deps.spawn(deps.isRoot ? argv : ["sudo", ...argv], { stdin: "inherit" });
  if (code === 0) deps.out(`restarted ${HOST_SERVICE}\n`);
  else deps.err(`hx: could not restart ${HOST_SERVICE} (exit ${code}); run: sudo systemctl restart ${HOST_SERVICE}\n`);
}
