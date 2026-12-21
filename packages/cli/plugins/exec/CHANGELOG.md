# exec plugin changelog

The `exec` official plugin (`exec.run`, `POST /exec`). Until it is released on its own, its version is the hx build
version (`YYYY.MM.DD-<sha>`); each heading below is the date part of the first build that carries the change.

## 2026.12.21

- New: runs one non-interactive command as the host's account for the node owner and streams its output and exit
  status back. `hx @node run` uses it on nodes that cannot serve Tailscale SSH (the macOS Tailscale app). Owner only
  with a fresh whois on every call, audited to syslog as `hx-exec`, off until enabled. `settings.exec.maxSeconds`
  caps how long a command runs (default 3600). No terminal and no stdin.
