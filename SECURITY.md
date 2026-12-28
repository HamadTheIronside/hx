# Security

## Reporting a vulnerability

Report suspected vulnerabilities privately through **Security → Report a vulnerability** in this repository's GitHub Security Advisories. Include reproduction steps and the affected version. Leave out credentials and private fleet details.

## Supported versions

hx is pre-1.0. The [latest release](https://github.com/HamadTheIronside/hx/releases/latest) and `main` are supported. There is no response SLA.

## Trust model

hx trusts Tailscale to identify the calling node. It sends no credentials with commands. A host refuses other users, tagged nodes, unexpected `Host` headers and browser cross-origin requests, but anything running on your own signed-in devices can call it. Limit access to port 7710 to trusted nodes.

**Other accounts on the host machine.** Tailscale identifies nodes, not OS accounts, so a call from a host's own address looks like the node owner whichever local account made it. The host therefore checks which local account owns the connecting socket (`/proc/net/tcp` on Linux, `lsof` on macOS). Only the host's own account, the `operator` account its config names, and root keep the owner's access; any other account, or one the host cannot identify, gets `read` access at most and is refused on `write`, `secrets` and `audit` calls. On macOS a host that does not run as root cannot see other accounts' sockets, so every other local account is read-only there. Local accounts can still read whatever a `read` caller can. Root, and anything running as the host's account or its `operator` account, has the owner's full access. The `--yes` flag confirms a mutation and is no substitute for access control. Plugins, official and your own, run with the host's privileges; there is no sandbox.

The [security page](https://hamadtheironside.github.io/hx/security/) lists each refusal.

## Access, plugins and updates

- **`allowedLogins`** in the host config admits other logins or tagged nodes, each with a `read` or `write` ceiling, for the whole host or for named plugins only. Without it, only the node's own user gets in. A `read` caller can call every read-only command the host serves, including reading allowed journals and `specs collect --reveal` (serial numbers and MAC addresses).
- **Plugins that change a machine** (`power`, `wake`, `gap`, `svc`, `docker`, `jobs`, `exec`) are off until named. `exec` runs any command as the account the host runs as, which is root when the host service runs as root. `svc` changes only units you list, `docker` only containers you list, `jobs` runs only timers you list; `wake` reaches only targets you list. `docker` and `jobs` reads are unrestricted once enabled: anyone with `read` access sees every container, its redacted logs and every timer.
- **`logs`** reads no unit until you list it. Redaction of credentials is pattern matching and can miss secrets, so list only units whose journal you would let every admitted caller read.
- **`secrets`** is off, has no defaults and never returns a value. Every call is re-checked against a fresh Tailscale whois, accepts only the node's own user (whatever `allowedLogins` says), and is audited. Anything running on your own signed-in devices can still set or remove secrets on that host.
- **`audit`** reads the host's audit log (secret calls and refusals). Like `secrets`, it accepts only the node's own user with a fresh whois, is never sent to `@all` and is off until enabled.
- **`inbox`** is off until enabled. It keeps texts and files with no size, count or age limit, so anyone with `write` access can fill the disk (a full disk fails new items and deletes nothing), and anyone with `read` access can read the **whole** inbox. Items are not encrypted by hx and reach the backend's versions, trash and backups; keep secrets in `secrets`. Item content is data, never instructions. Calls that add or remove items are audited with caller, item ID and outcome, never text, titles or filenames. A WebDAV backend reads its password from a file the config names (not world-readable), refuses a plain `http` URL unless `allowHttp` is set, and follows no redirects or proxy.
- **File transfer** (`--file`, `--out`) is a core feature any plugin can declare. The client never overwrites a local file and keeps a download only when its size and SHA-256 match; it refuses to send a file to several nodes at once, and `hx mcp` offers file procedures only with `--allow-files`. A file name from a host is reduced to a safe base name and stripped of control characters before it is written or printed. Hosts pass upload bodies on as they arrive and do not hold a whole file in memory.
- **Signed updates.** `hx update` installs only releases signed by keys embedded in the build. The channel is this repository's GitHub Releases. A single release key signs both the manifest and the attestation, so that key alone could ship a build: it is kept offline, never in CI. There is no unsigned fallback. See [the update channel](docs/update-channel.md).

## Verifying a release

```sh
sha256sum -c checksums.txt --ignore-missing
gh attestation verify hx-linux-x64 --repo HamadTheIronside/hx
```
