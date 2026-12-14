---
layout: default
title: Quickstart
---
# Quickstart

**Pre-release walkthrough.** Public installation instructions are pending. The steps below describe the intended setup.

1. Connect two machines to the same tailnet. We'll call them `pc` and `nas`. Each needs Linux x64 or macOS arm64.
2. Install hx on both machines once the checksum-verified installer is available. It uses a pinned version of Bun.
3. Run `hx init` on each machine.
4. On `pc`, run `hx nodes` and look for `nas`. Then check disk usage on that node.

   ```sh
   hx @nas disk
   ```

Run `hx @all disk` to compare both machines. Use `hx health` to see what needs attention.

Read [Concepts](concepts.md) before running commands that change state.
