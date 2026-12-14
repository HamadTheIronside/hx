---
title: 'hx 0.2.0: what is on main'
description: A draft devlog on 0.2.0. The source is public, but it is not released and the update signing keys do not exist yet.
date: 2026-12-14T13:00:00Z
draft: true
---

[v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0) is out, with one plugin, `disk`. This draft is about what has landed on `main` since.

**0.2.0 is not released.** There is no tag, binary or npm package for it, and I'm not giving a date. The update signing keys are not created yet. To try it, [build from source](/hx/install/#from-source).

## More plugins

The catalog on `main` has ten. `specs`, `gpu` and `health` join `disk` as read-only. `logs` reads the journal, but only for units you list, and redacts credentials before anything leaves the host.

Five more are off until you name them: `power`, `wake`, `gap`, `svc` and `secrets`. `svc` changes only units you list. `secrets` is write-only: you can set and remove a value, and no command gives it back. The [plugin reference](/hx/docs/plugin-reference/) has the details and each changelog.

## Hosts

- `hx host install` runs the host at boot with systemd.
- Host configs have a `schemaVersion`. A v0.1.0 file keeps loading.
- `allowedLogins` admits another login or a tag, with a read or write ceiling.
- `hx plugin enable` and `disable` edit the config for you.

## Clients and agents

Tables fit the terminal, errors say what to check, and `hx mcp` can be limited to read-only tools or to chosen plugins. The [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples) has host configs, modules and MCP entries that a test keeps valid.

## Updates, and what is missing

`hx update` verifies a signed manifest, a build attestation and the artifact's digest, swaps the binary and puts the old one back if the new one doesn't run. The code and a rotation drill are tested. None of it is in service:

- the root, release and attestation keys are not generated;
- the embedded keyring is empty, so every build refuses to update;
- no update channel is published, and the release workflow doesn't sign one.

Also pending: `@hx-exec/sdk` on npm. The publish workflow is in place and has published nothing.

## Before a release

The signing ceremony, the SDK's version and first publish, and release notes. Until then, the [installer](/hx/install/) gives you v0.1.0.
