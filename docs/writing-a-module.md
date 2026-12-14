---
layout: default
title: Writing a module
---
# Writing a module

**Pre-release sketch.** The module API is unstable. Package layout and registration instructions are pending.

A module package has two parts. The contract declares typed inputs, outputs, and which actions mutate state. The host implementation performs those actions on the node where the module lives.

For example, a hypothetical cache module could expose two actions.

| Action | Contract | Host implementation |
| --- | --- | --- |
| Inspect | Read, returns a byte count | Measure the cache size |
| Clear | Mutation, requires `--yes`, returns a byte count | Clear the cache and report bytes freed |

These are example actions for your own module. They do not ship with hx.

[Back to the guides](index.md)
