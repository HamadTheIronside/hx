---
layout: default
title: Concepts
---
# Concepts

## Nodes and modules

A node is a machine running hx on your tailnet. A module provides typed commands on the node that hosts it. For example, `hx @nas disk` asks `nas` for disk usage. Use `@all` to target the fleet.

## Discovery

Each node advertises its modules at `/.well-known/hx` on port 7710. The CLI uses this information to discover what each node offers.

## Identity and trust

hx relies on Tailscale to identify the calling node. It sends no credentials with commands. Treat access to hx on your tailnet as privileged, especially where callers can run commands such as `hx @build run -- uptime`.

## Changes and review

Mutations require explicit confirmation with `--yes`. Confirmation expresses intent. It does not establish identity or grant access.

Use the audit log to review activity and check gaps for missing coverage. Run `hx health` for a summary. `Needs you: none` means hx has no items to flag.

[Back to the guides](index.md)
