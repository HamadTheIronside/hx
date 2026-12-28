# hx

## Setting up or using hx

Follow [skills/hx-setup/SKILL.md](skills/hx-setup/SKILL.md) (published as <https://hamadtheironside.github.io/hx/agents.md>). hx describes itself, so ask `hx help` for commands, flags and plugins instead of reading them from the source.

## Changing this repository

- hx is developed and released here. Read [CONTRIBUTING.md](CONTRIBUTING.md). Sign off every commit.
- Before pushing, the maintainer runs the [leak scan](docs/releasing.md#before-pushing). Nothing private belongs here.
- The commands CI runs are in [ci.yml](.github/workflows/ci.yml). Run the ones your change touches.
- The website is in `site/`. Releases and how the site is deployed: [docs/releasing.md](docs/releasing.md).
- No versions in `package.json` or docs: the release tag is the only source.
- Plugin tables in the docs are generated from the plugin catalog. Don't edit them by hand: [regenerate them](docs/releasing.md#plugin-tables).
- Keep skills and the agent guide about discovery: they name no versions, plugins or plugin commands.
