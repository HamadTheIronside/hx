---
layout: default
title: Concepts
---
# Concepts

## Nodes, hosts and modules

A node is a machine on your tailnet. A node running an hx host can serve modules, and each module groups typed commands. `hx @nas disk usage` asks the host on `nas` to run the `usage` command of its `disk` module.

## Discovery

A host describes itself at `/.well-known/hx` and publishes its commands as an OpenAPI document. It serves both on port 7710 by default. The public client fetches and caches that document, so it needs no built-in knowledge of your modules.

## Identity and trust

The host asks the local Tailscale daemon who owns each connection. It accepts the user the node is signed in as, and refuses other users and tagged devices. Clients send no credentials.

Anyone who can use one of your signed-in devices can call your hosts. Treat that access as privileged.

## Modules are code

A module runs inside the host with the host's privileges. The host loads only the local files named in its config.

## Changing state

Commands declare whether they are read-only. The public client only calls read-only commands. The full client asks before a write, but that prompt records intent and is not access control.

[Back to the guides](index.md)
