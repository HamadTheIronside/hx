# Security

hx trusts Tailscale to identify the calling node. It sends no credentials with commands. A host refuses other users, tagged nodes, unexpected `Host` headers and browser cross-origin requests, but anything running on your own signed-in devices can call it. Limit access to port 7710 to trusted nodes. The `--yes` flag confirms a mutation and is no substitute for access control.

Report suspected vulnerabilities privately through **Security → Report a vulnerability** in this repository's GitHub Security Advisories. Include reproduction steps and the affected version. Leave out credentials and private fleet details.
