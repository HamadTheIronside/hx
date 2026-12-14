# Security

## Reporting a vulnerability

Report suspected vulnerabilities privately through **Security → Report a vulnerability** in this repository's GitHub Security Advisories. Include reproduction steps and the affected version. Leave out credentials and private fleet details.

## Supported versions

hx is pre-1.0. [v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0) is the only release. `main` carries 0.2.0, which is **not released**; reports against it are welcome too. There is no response SLA.

## Trust model

hx trusts Tailscale to identify the calling node. It sends no credentials with commands. A host refuses other users, tagged nodes, unexpected `Host` headers and browser cross-origin requests, but anything running on your own signed-in devices can call it. Limit access to port 7710 to trusted nodes. The `--yes` flag confirms a mutation and is no substitute for access control. Plugins and modules run with the host's privileges; there is no sandbox.

The [security page](https://hamadtheironside.github.io/hx/security/) lists each refusal.

## Added in 0.2.0 (not released)

- **`allowedLogins`** in the host config admits other logins or tagged nodes, each with a `read` or `write` ceiling. Without it, only the node's own user gets in. A `read` caller can call every read-only command the host serves, including reading allowed journals and `specs collect --reveal` (serial numbers and MAC addresses).
- **Plugins that change a machine** (`power`, `wake`, `gap`, `svc`) are off until named. `svc` changes only units you list; `wake` reaches only targets you list.
- **`logs`** reads no unit until you list it. Redaction of credentials is pattern matching and can miss secrets, so list only units whose journal you would let every admitted caller read.
- **`secrets`** is off, has no defaults and never returns a value. Every call is re-checked against a fresh Tailscale whois, accepts only the node's own user (whatever `allowedLogins` says), and is audited. Anything running on your own signed-in devices can still set or remove secrets on that host.
- **Signed updates.** `hx update` installs only releases signed by keys embedded in the build. **Those keys do not exist yet:** the embedded keyring is empty, no channel is published and every build refuses to update. There is no unsigned fallback. See [the update channel](docs/update-channel.md).

## Verifying a release

```sh
sha256sum -c checksums.txt --ignore-missing
gh attestation verify hx-linux-x64 --repo HamadTheIronside/hx
```
