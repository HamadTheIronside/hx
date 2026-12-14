---
title: Plugins
description: Planned opt-in official plugins.
---

:::caution[Planned]
Nothing on this page has shipped. Names, commands and config may change. Today a host rejects a `plugins` key.
:::

Official plugins are first-party modules that come with hx and stay **off until you name them**. A host then only offers what you chose to enable.

## The plan

- Plugins are compiled into hx. There is nothing extra to download.
- The host config names the ones to enable, next to your own [modules](/hx/docs/writing-a-module/).

  ```json
  {"plugins": ["disk"], "modules": ["./rootfs.ts"]}
  ```

- `plugins` holds names only, so editing that list can't introduce new code. `modules` stays the way to load your own files.
- Commands to list, enable and disable plugins, such as `hx plugin enable disk`, are a planned convenience on top of the config.
- The first plugin is `disk`, which is read-only. It is a built-in reference module today.

## Core and plugins

The core stays small: discovery, the identity check and routing. It holds no credentials. A capability that not every node needs belongs in a plugin.

## What a plugin is not

A plugin is not a sandbox. Like any module, it runs inside the host with the host's privileges. See [Concepts](/hx/docs/concepts/).
