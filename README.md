# hx

one command line for every node on your tailnet

When your fleet outgrows SSH aliases and hope, Kubernetes can feel like a lot just to find out which machine is running out of disk. hx gives you typed commands across Tailscale.

## 30-second demo

Illustrative output on a two-node fleet.

```console
$ hx nodes
nas    online
build  online

$ hx @all disk
NODE   USED    TOTAL
nas    1.2 TB  4 TB
build  180 GB  500 GB

$ hx health
Needs you: none
```

## How it works

- Target one node with `@nas` or the whole fleet with `@all`.
- Each node hosts its own modules and advertises them at `/.well-known/hx` on port 7710.
- The calling Tailscale node supplies identity. hx sends no credentials.
- Mutations require `--yes`. The audit log, gaps, and health checks help you review fleet activity.
- The core includes an MCP mode. No web dashboard ships with hx.

## Install

Pre-release. Install instructions are coming. The installer verifies checksums and uses a pinned version of Bun.

## Extend hx

Package your own modules separately from the public core. Each package pairs a typed contract with an implementation that runs on the host. See [Writing a module](docs/writing-a-module.md) or start with the [quickstart](docs/quickstart.md).

## Limitations

Tailscale is required. Supported platforms are Linux x64 and macOS arm64. hx is pre-1.0 and the module API may change.

## Support

I run this on my own fleet. Issues welcome, no SLA. I prefer [pull requests](CONTRIBUTING.md) over feature requests. [Report security issues privately](SECURITY.md).

## License

[AGPL-3.0](LICENSE)
