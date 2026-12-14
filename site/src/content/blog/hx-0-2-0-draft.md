---
title: 'hx 0.2.0: what is on main'
description: A draft devlog on 0.2.0. The source is public and the update signing keys exist, but it is not released yet.
date: 2026-12-14T13:00:00Z
draft: true
---

[v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0) is out, with one plugin, `disk`. This draft is about what has landed on `main` since.

**0.2.0 is not released yet.** There is no tag, binary or npm package for it, and I'm not giving a date. To try it, [build from source](/hx/install/#from-source).

## More plugins

The catalog on `main` has thirteen. `specs`, `gpu` and `health` join `disk` as read-only. `logs` reads the journal, but only for units you list, and redacts credentials before anything leaves the host.

Eight more are off until you name them: `power`, `wake`, `gap`, `svc`, `docker`, `jobs`, `secrets` and `audit`. `svc` changes only units you list, `docker` only containers you list, and `jobs` runs only timers you list. `secrets` is write-only: you can set and remove a value, and no command gives it back; `secrets expiry` warns before one runs out. `audit` reads back the host's audit log, for the node's owner only. The [plugin reference](/hx/docs/plugin-reference/) has the details and each changelog.

## Hosts

- `hx host install` runs the host at boot with systemd.
- Host configs have a `schemaVersion`. A v0.1.0 file keeps loading.
- `allowedLogins` admits another login or a tag, with a read or write ceiling.
- `hx plugin enable` and `disable` edit the config for you.

## Clients and agents

Tables fit the terminal, errors say what to check, and `hx mcp` can be limited to read-only tools or to chosen plugins. Common commands have short forms: `hx @nas logs nginx -f`, `hx @nas svc restart nginx`, `hx @nas disk`. `hx health` gives one verdict for the whole fleet with an exit code a script can use, and `hx @all specs --diff` shows what hardware changed since you last looked. The [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples) has host configs, modules and MCP entries that a test keeps valid.

## Updates, and what is missing

`hx update` verifies a signed manifest, a build attestation and the artifact's digest, swaps the binary and puts the old one back if the new one doesn't run. The code and a rotation drill are tested, and the keys now exist:

- a root key and a release key were generated, encrypted, and their public halves embedded in every build;
- release builds have the channel built in: this repository's GitHub Releases, so there is no extra server;
- the release workflow publishes the signed manifest and attestation, but only after checking them with the client's own verification. The signing key stays offline.

What's still missing is the first signed manifest: v0.2.0, sequence 1, published right after the tag. Also pending: `@hx-exec/sdk` 0.2.0 on npm, which publishes with the same tag.

## Before a release

Tag v0.2.0, sign and publish its channel entry. Until then, the [installer](/hx/install/) gives you v0.1.0.
