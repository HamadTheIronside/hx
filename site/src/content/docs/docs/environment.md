---
title: Environment setup
description: Bring your dotfiles to a new machine with chezmoi. hx clones them, installs the tools they declare and applies them.
---

[chezmoi](https://www.chezmoi.io/) keeps your dotfiles in a git repository and writes them into your home directory. In that repository, `dot_zshrc` becomes `~/.zshrc`, a name ending in `.tmpl` is a template, and `.chezmoidata.toml` holds data for those templates. hx adds two things on top: it sets up a fresh machine in one command, and it installs the tools your repository declares with the machine's own package manager.

## What you need

- hx on the machine and a normal account. hx refuses to set up an environment as root.
- `git`. If chezmoi is missing, hx downloads a pinned, checksum-verified build into `~/.local/bin`, which also needs `curl` and `tar`.
- A chezmoi repository. If you don't have one yet, the [example](#try-it-with-a-local-example) below makes one.

## Set it up

```sh
hx init --environment --dotfiles your-name/dotfiles
```

`hx init` first does its usual device setup (Tailscale, device name, sign-in), skipping what is already done. Then it:

1. clones the repository into `~/.local/share/chezmoi`,
2. installs the tools `.chezmoidata.toml` declares, if it declares any,
3. runs `chezmoi apply`, and
4. saves the repository to your client config, so `hx me` finds it later.

`--dotfiles` implies `--environment`. Without `--dotfiles`, and with no repository configured, hx asks for one on a terminal (an empty answer skips the step). Without a terminal it stops with exit code 2 and lists the ways to configure one. `hx init --environment --dry-run` lists every step without changing anything.

The repository can be:

| Form | Example |
| --- | --- |
| GitHub `owner/repo` | `your-name/dotfiles` |
| GitHub URL | `https://github.com/your-name/dotfiles`, `git@github.com:your-name/dotfiles.git` |
| Any other git URL | `https://gitlab.com/your-name/dotfiles.git`, `ssh://git@example.com/dotfiles.git`, `file:///srv/git/dotfiles.git` |
| A local path | `~/src/dotfiles`, `/srv/git/dotfiles`, `./dotfiles` |

A relative path needs its `./` or `../`: `dotfiles/mine` means the GitHub repository.

## Try it with a local example

This makes a one-file repository on the machine itself and applies it. It needs no GitHub account and installs no packages.

```sh
mkdir -p ~/hx-example-dotfiles/dot_config/hx-example
cd ~/hx-example-dotfiles
printf 'profile={{ env "HX_DOTFILES_PROFILE" }}\n' > dot_config/hx-example/profile.tmpl
git init -q && git add -A
git -c user.name=hx -c user.email=hx@example.invalid commit -qm "example dotfiles"
hx init --environment --dotfiles ~/hx-example-dotfiles
cat ~/.config/hx-example/profile
```

The last line prints `profile=base`. [Undo](#undo) removes it again.

## Declare the tools to install

hx reads one table from `.chezmoidata.toml`: `[sources]`. Every other key in the file stays ordinary chezmoi template data, and a repository without the file, or without `[sources]`, simply installs nothing.

```toml
[sources.shared]
git = { source = "system", package = "git", tier = "base" }
fzf = { source = "system", package = "fzf", tier = "common" }
ripgrep = { source = "system", package = "ripgrep", command = "rg", tier = "common" }

[sources.fedora]
fd = { source = "system", package = "fd-find", tier = "dev" }

[sources.debian]
fd = { source = "system", package = "fd-find", command = "fdfind", tier = "dev" }

[sources.macos]
fd = { source = "system", package = "fd", tier = "dev" }
```

| Key | Means |
| --- | --- |
| table | `shared` applies on every OS. `fedora`, `debian` (Debian and Ubuntu) and `macos` add entries or replace a shared entry of the same name. |
| `source` | `"system"`: a package from the OS package manager. |
| `package` | The package to install. |
| `command` | The executable it provides, when it differs from the entry's name. hx checks that your login shell finds it. |
| `tier` | `base` for every profile, `common` for the `base` and `dev` profiles, `dev` for `dev` only. |

A profile is `base` (the default), `dev` or `server`. Pick one with `--profile` on `hx me`. Your templates see it as `{{ env "HX_DOTFILES_PROFILE" }}`. The `dev` profile also makes Zsh your login shell, after checking that it starts.

| OS | Installs with | Notes |
| --- | --- | --- |
| Fedora | `dnf` | Uses `sudo`. |
| Debian, Ubuntu | `apt-get` | Uses `sudo`. |
| macOS | Homebrew | Runs as you, never with `sudo`. Without Homebrew, hx says how to get it and which packages to install by hand. |
| NixOS | nothing | Declare packages in your system configuration. |
| Other Linux | nothing | hx applies your files and tells you to install the declared tools yourself. |

After applying, hx checks that every declared tool is the one your login shell runs. When it is not, `hx me status` shows where each one comes from.

## Day to day

| Command | Does |
| --- | --- |
| `hx me status` | The repository, where hx found it, the profile, and each declared tool with where your login shell finds it. |
| `hx me diff` | What `apply` would change in your files. |
| `hx me apply` | Installs missing declared tools, then applies. `--dry-run` changes nothing. |
| `hx me update` | `git pull --ff-only`, then applies. |

Each takes `--profile base|dev|server` and `--dotfiles <repo>`. They stream chezmoi's own output, so there is no `--json`. They behave the same on Linux and macOS.

Exit codes: 0 when done, or when you declined a step that needed your consent. 1 when something failed; the message says what to do next. 2 for a usage error, or when no repository is configured and there is no terminal to ask on.

hx never applies a checkout that tracks a different repository than the one configured: it stops and names both.

## Where hx finds the repository

The first of these wins:

1. `--dotfiles <repo>`
2. the `HX_DOTFILES_REPO` environment variable
3. `environment.repo` in the client config, `~/.config/hx/config.json` (or the file in `HX_CONFIG`)

```json
{"environment": {"repo": "your-name/dotfiles"}}
```

hx writes that key itself when you answer the prompt or pass `--dotfiles`, and keeps every other key in the file. `HX_DOTFILES_REPO` is never saved.

## GitHub sign-in

hx clones a GitHub repository anonymously first, so a public repository needs no account and no sign-in.

If that fails, the repository is private or does not exist, and hx asks:

```text
your-name/dotfiles did not clone without signing in: it is private or does not exist. Declining skips cloning and applying the profile. Sign in to GitHub with gh to clone it? [y/N]
```

- **No** (the default) stops the environment step. hx starts no sign-in, saves nothing and exits 0. Run `gh auth login --hostname github.com --web` yourself later, then `hx init --environment` again.
- **Yes** installs the GitHub CLI if it is missing, opens the browser sign-in and clones with it.

If `gh` is already signed in, hx clones with it directly. Without a terminal, hx never signs in: it stops and prints the command to run. SSH addresses (`git@github.com:...`) use your SSH keys and never involve `gh`.

## Undo

chezmoi overwrites the files it manages and keeps no copy of the old ones, so back up anything you care about before the first apply.

To remove the environment:

1. See what chezmoi wrote: `chezmoi managed` (use `~/.local/bin/chezmoi managed` if hx installed chezmoi). Delete or restore those files.
2. Remove the clone and chezmoi's state: `rm -rf ~/.local/share/chezmoi ~/.config/chezmoi`
3. Remove the `environment` key from `~/.config/hx/config.json`.

Packages hx installed stay installed. `hx me status` lists them while the clone is still there; remove them with your package manager. The pinned chezmoi is the single file `~/.local/bin/chezmoi`.
