---
title: Troubleshooting
description: Symptom, cause and fix for the setup failures people hit first, in the words hx prints.
---

Start with `hx health`. It checks this device's Tailscale, host config, plugins, update channel and permissions, and prints a `fix:` line under each problem. It exits 0 when all is well, 1 on a warning and 2 on a failure. `hx @<node> health check` runs the same checks on a node that serves the `health` plugin.

`hx nodes` is the second tool. A node's `STATUS` is `ok`, `offline` (Tailscale says the machine is off), `no hx host` (the machine is on but no hx host answered) or `error` (a host answered but its commands could not be read). `hx nodes --json` adds the reason in `error`.

## `hx: command not found` after installing

**Symptom.** The installer finished, but your shell says `hx: command not found` or `zsh: command not found: hx`.

**Cause.** The installer puts hx in `~/.local/bin` and edits no shell profile. On many systems that directory is not on `PATH` yet, and a shell that was already open does not see a change anyway. It also happens when another `hx` earlier on `PATH` shadows this one (`command -v hx` shows which).

**Fix.** The installer prints the profile line for your shell. For zsh, bash and similar shells it is:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc   # bash: ~/.bashrc (Linux) or ~/.bash_profile (macOS)
```

For fish, run `fish_add_path ~/.local/bin`. Then open a new terminal. Until then, run `~/.local/bin/hx` by its full path.

## macOS will not open a downloaded binary

**Symptom.** After downloading `hx-darwin-arm64` in a browser, macOS says it cannot verify the developer and will not run it.

**Cause.** A browser quarantines what it saves, and the macOS binary is ad-hoc signed, not notarized by Apple. The installer and `curl` set no quarantine flag, so they are not affected.

**Fix.** Check the checksum and attestation as shown on the [install page](/hx/install/#by-hand), then clear the flag before installing: `xattr -d com.apple.quarantine hx-darwin-arm64`. Or use the one-line installer.

## Tailscale is not installed or not signed in

**Symptom.** Every client command stops with one of these:

```text
hx: Tailscale is not installed. Run `hx init`.
hx: Tailscale is NeedsLogin, not connected. Run `hx init` to sign in.
hx: Tailscale is Stopped, not connected. Run `hx init` to sign in.
```

On a host, `hx host` prints `waiting for tailscale (NeedsLogin)` or `waiting for tailscale (tailscaled not reachable)` and keeps retrying. It starts serving when Tailscale is up and has an IPv4 address.

**Cause.** hx finds nodes with `tailscale status --json` and asks the local Tailscale daemon who is calling. Without a running, signed-in daemon it has neither. On macOS the `tailscale` command may exist only inside the Tailscale app. hx looks there too.

**Fix.**

- `hx init` installs Tailscale, names the device and signs it in. `hx init --dry-run` prints the steps first.
- If Tailscale is installed but stopped, run `sudo tailscale up`. On Linux, if the daemon is not running, `sudo systemctl enable --now tailscaled` first. On macOS, open the Tailscale app or run `brew services start tailscale`.
- Sign in as the same user on every machine. A node signed in as someone else, or a tagged node, is refused until the host config admits it with [`allowedLogins`](/hx/docs/configuration/#allowedlogins).

## A node shows "no hx host"

**Symptom.** `hx nodes` lists the node with `no hx host`, and a command to it fails with the reason:

```text
hx: @nas: timed out
hx: @nas: Unable to connect. Is the computer able to access the url?
```

The machine you are typing on shows `no hx host` as well unless it runs a host itself. That is normal.

**Cause.** The reason tells the two common causes apart.

- `timed out`: packets to port 7710 are being dropped. Your tailnet policy does not let this client reach that node on port 7710 (see [the next section](#your-tailnet-policy-blocks-port-7710)). A slow relayed path can cause it too. The client waits 800 ms per node by default.
- `Unable to connect`: the machine answered but nothing is listening on 7710. The host is not running, it crashed, or it listens on another port (`HX_PORT`).
- `not an hx host`: something else answers on that port.
- `hx host identity does not match the tailnet peer`: the host reports a different node name than Tailscale lists for that address.

**Fix.** On the node:

1. Run `hx host` in a terminal. It stays in the foreground and serves until you stop it. If that works, the host was not running.
2. To keep it running, install it as a service. On Linux, `sudo hx host install` adds a systemd unit. Check it with `systemctl status hx-host` and `journalctl -u hx-host -n 20`. On macOS, `hx host install` without sudo adds a launchd agent that starts at login. See [host setup](/hx/docs/host-setup/).
3. If you changed the port with `HX_PORT` on the host, set the same value on the client.
4. For a slow path, give the client longer: `HX_PROBE_TIMEOUT_MS=3000 hx nodes`.

`hx health` on the node prints the fix line for a service that is stopped or not enabled at boot.

## Your tailnet policy blocks port 7710

**Symptom.** The host runs, `hx host` on the node is happy, and from another machine `hx nodes` shows `no hx host` with `timed out`. A plain request hangs:

```sh
curl --max-time 3 http://100.64.0.2:7710/.well-known/hx
```

Use the node's Tailscale address from `hx nodes`. The host listens on that address only, so `localhost` on the node proves nothing.

**Cause.** Tailscale drops traffic your access policy does not allow, with no error. With the default policy everything is allowed. A restrictive policy needs a rule for port 7710 from the client to the host.

**Fix.** Add a rule for `tcp:7710` from the clients you trust to the hosts, in your tailnet policy file (Tailscale admin console, Access controls). For machines owned by the same user:

```json
{
  "grants": [
    { "src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["tcp:7710"] }
  ]
}
```

Headscale takes the equivalent rule in its own policy. A host accepts only callers signed in as its own user unless [`allowedLogins`](/hx/docs/configuration/#allowedlogins) says otherwise, so keep the rule as narrow as the people you mean to admit.

If the request gets through but the answer is `403`, the policy is fine and identity is the problem: the caller is another user or a tagged device. A tagged host has no owner and accepts nobody. A `421` means the request named the host by something other than its Tailscale IP, node name or MagicDNS name.

## A plugin is not enabled

**Symptom.** A command that should exist stops with:

```text
hx: @nas: plugin "svc" is not enabled on this host; run "hx plugin enable svc" there and restart hx host
```

Called straight over HTTP the same thing is a `404` with a hint:

```json
{"error":"Not Found","hint":"plugin \"svc\" is not enabled on this host; run \"hx plugin enable svc\" there and restart hx host"}
```

**Cause.** A host serves only the plugins its config names. With no config it serves the read-only ones. Plugins that change a machine (`svc`, `docker`, `jobs`, `power`, `wake`, `gap`) are off until you name them, and `secrets` and `audit` are off by design. [Plugins](/hx/plugins/) lists each one.

**Fix.** Enable it on that node and restart the host:

```sh
hx @nas plugin list                      # STATE shows enabled or disabled for each plugin
hx @nas plugin enable svc --restart      # runs on the node like hx run: Tailscale SSH as your login, else exec as the host's account
```

Or, on the node, `hx plugin enable svc --restart`. A read-only plugin switches on at once. A plugin that changes the machine prints what it allows and asks first. `svc`, `docker` and `jobs` also need an allowlist of units, containers or timers in the host config before they change anything. `hx plugin show <name>` prints the settings. A plugin with required settings, like `secrets`, is added to the host config by hand.

## An unsupported platform

**Symptom.** The installer stops with:

```text
hx install: no release binary for Darwin x86_64; builds exist for Linux x64, Linux arm64 and macOS arm64
```

For another OS or CPU the installer prints the same message with your own. If you build hx from source on an unsupported OS, `hx init` stops with `unsupported OS: win32 (hx supports Linux and macOS)`.

**Cause.** hx ships for Linux x64, Linux arm64 and macOS on Apple silicon. There is no Windows build and no Intel Mac build.

**Fix.** There is no workaround that hx supports.

- **Windows.** Run hx on Linux machines on the tailnet and reach them from Windows with Tailscale SSH. A Windows machine can't run the hx client or a host. WSL2 reports itself as Linux, so the installer will run there, but it is untested, and a WSL instance is its own node only if you sign Tailscale in inside it.
- **Intel Mac.** The release has no binary for it, and building from source on one is untested. Use an Apple silicon Mac or a Linux machine for hx, and keep the Intel Mac as a Tailscale SSH target.
- **Other Linux CPUs** (32-bit, RISC-V) have no binary either.

Machines that do not run an hx host are still reachable through `hx ssh`, `hx run`, `hx cp` and `hx sync`, which use Tailscale SSH and need no hx host on the other end. A node without Tailscale SSH (the macOS Tailscale app) runs `hx run` through its hx host's [`exec`](/hx/docs/plugin-reference/#exec) plugin, so it needs one there. See [concepts](/hx/docs/concepts/).

## Still stuck

Collect `hx version`, the platform, the command you ran and its full output, with real hostnames and addresses replaced by placeholders, and [open an issue](https://github.com/HamadTheIronside/hx/issues/new/choose). There is no response SLA.
