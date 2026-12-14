---
title: hx documentation
description: What hx is and where to start.
---

hx is one command line for the machines on your tailnet. It is pre-1.0. [Install](https://hamadtheironside.github.io/hx/install/) the binary, or read the [source](https://github.com/HamadTheIronside/hx/tree/main/packages).

:::note[Versions]
[v0.1.0](https://github.com/HamadTheIronside/hx/releases/tag/v0.1.0) is the only release. Pages mark anything that is **0.2.0**: it is on `main`, **not released yet**, and needs a [build from source](/hx/install/#from-source).
:::

1. [Quickstart](/hx/docs/quickstart/) goes from a host to your first command.
2. [Concepts](/hx/docs/concepts/) explains hosts, plugins, discovery and trust.
3. [Writing a module](/hx/docs/writing-a-module/) builds a command and loads it on a host.
4. [Host setup](/hx/docs/host-setup/) covers running a host, including at boot.
5. [Configuration](/hx/docs/configuration/): host config, `allowedLogins` and plugin settings.
6. [Plugin reference](/hx/docs/plugin-reference/): every plugin, its risk and its status.
7. [Updates](/hx/docs/updates/): how to update, and the state of signed updates.
8. [CLI reference](/hx/docs/cli-reference/) and [SDK reference](/hx/docs/sdk-reference/) list commands and types.

The [examples gallery](https://github.com/HamadTheIronside/hx/tree/main/packages/cli/examples) has ready host configs, modules and MCP entries (0.2.0). See also the [plugin catalog](/hx/plugins/), [installation](/hx/install/) and the [trust model](/hx/security/).
