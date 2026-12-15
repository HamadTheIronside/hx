---
title: Network and identity
description: What hx needs from Tailscale, how to run it on Headscale, and the way out if you leave Tailscale.
---

hx runs on Tailscale. Tailscale connects your machines and tells a host who is calling. hx adds no VPN, accounts or tokens of its own. This page lists everything hx expects from that network, so you can tell what a switch to another network would cost.

## What hx uses

| Where | What it uses | What it is for |
| --- | --- | --- |
| Client inventory | `tailscale status --json` | Finds nodes, their addresses and whether they are online. |
| Client to host | The peer's Tailscale IPv4 address (`100.64.0.0/10`), port 7710 | Sends calls only to an address the inventory lists for that node. |
| Host identity | tailscaled's local API: `status` and `whois` | Gets this node's owner and the login or tags behind each connection. |
| `ssh`, `run`, `cp`, `sync` | OpenSSH over the tailnet | Opens a shell or copies files. A host isn't needed for these. |
| `hx init` | The `tailscale` CLI | Installs Tailscale, signs the node in and names it. |

On the host, the [identity check](/hx/docs/concepts/#identity-and-trust) gets its answers through one small interface with two calls. The first says whether the network is up and who owns this node. The second says which login or tags own the connection's address. Nothing else on the host knows which network gives the answers.

`hx ssh` uses the full peer DNS name for SSH configuration and known_hosts while connecting to the tailnet IP. On first contact, verify the fingerprint at the terminal prompt. Without a terminal, the key must already be trusted and authentication must be noninteractive.

## Headscale

[Headscale](https://headscale.net) is a self-hosted coordination server for the Tailscale client. hx works with it unchanged, because the same `tailscaled` gives the same answers.

1. Sign each node in to your server, then run `hx init`. It sees the node is already signed in and only names it.

   ```sh
   sudo tailscale up --login-server https://headscale.example.com --ssh
   hx init
   ```

2. Use the login names that Headscale reports in [`allowedLogins`](/hx/docs/configuration/#allowedlogins). Check one with `tailscale whois <ip>`. Tags work the same way, as long as your Headscale policy assigns them.
3. `ssh`, `run`, `cp` and `sync` work if your Headscale policy allows Tailscale SSH.

Headscale's default address range is Tailscale's, which hx requires. If you changed `prefixes.v4`, keep it inside `100.64.0.0/10`.

## Leaving Tailscale

hx doesn't ship another network. To move to plain WireGuard or a similar network, you would replace each row of the table above:

- **Host identity.** Implement the host's two calls from your network's own peer table, a fixed map from address to login. The identity check, `allowedLogins` and ceilings stay as they are. The check can only be as strong as that map. WireGuard proves which key sent a packet, so each address must belong to one person's device.
- **Client inventory.** Point `HX_TAILSCALE_STATUS_FILE` at a JSON file with the shape of `tailscale status --json`. List `Self`, and give each peer a `HostName`, `DNSName`, `TailscaleIPs` and `Online`. Generate it from your network config.
- **Addresses.** Give nodes IPv4 addresses inside `100.64.0.0/10`. The client refuses to call any other address.
- **Shell and files.** Use your own `ssh` and `rsync`. `hx ssh` and the commands built on it need Tailscale SSH.
- **`hx init`.** Skip it. Set up the network yourself.

The first item is code in the host. The rest are configuration. A Tailscale or Headscale node needs none of it.
