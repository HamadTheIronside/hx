import { basename, dirname } from "node:path/posix";
import type { Top } from "./args.ts";
import { HxError, selectPeer, tailscaleState } from "./discovery.ts";
import { HX_SSH_TAG } from "./ssh-tag.ts";
import { hostKeyAlias, shQuote, sshArgv, sshHost, sshTarget, sshTransport } from "./remote.ts";
import { verifySelectedPeers } from "./selected-peer-dispatch.ts";
import type { Deps, Peer } from "./types.ts";

type Mode = "cp" | "sync";
type Operand = { node?: string; path: string };
type End = { peer?: Peer; path: string };
type Kind = "dir" | "file" | "missing" | "other";

function operand(value: string): Operand {
  const match = /^@([^:]+):([\s\S]*)$/.exec(value);
  if (!value || value.includes("\0") || (match && (!match[2] || match[1] === "all"))) {
    throw new HxError(`invalid transfer path ${JSON.stringify(value)}`, 2);
  }
  return match ? { node: match[1], path: match[2] === "-" ? "./-" : match[2]! } : { path: value === "-" ? "./-" : value };
}

const runAt = (end: End, user: string, argv: string[]) => end.peer ? sshArgv(end.peer, argv, { user, direct: true }) : argv;
const label = (end: End) => (end.peer ? `@${end.peer.name}:` : "") + JSON.stringify(end.path);
const shell = (argv: string[]) => argv.map(shQuote).join(" ");
// rsync parses -e itself: embedded double quotes are doubled, not backslash-escaped.
const rsh = (argv: string[]) => argv.map((arg) => `"${arg.replace(/"/g, '""')}"`).join(" ");
const dirPath = (path: string) => path.endsWith("/") ? path : path + "/";
const withoutTrailingSlash = (path: string) => path.replace(/\/+$/, "") || "/";
const relativeSafe = (path: string) => path.startsWith("/") || path.startsWith("./") ? path : "./" + path;
// Transfers need a two-way byte stream to rsync or tar on the node. The exec plugin streams output only (no stdin), so a
// node without Tailscale SSH is reached at its own sshd, which wants an SSH key; say so instead of a bare ssh failure.
const failed = (end: End, what: string, r: { code: number; stderr: string }) => new HxError(
  `${what} failed at ${label(end)} (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}` +
  (end.peer && r.code === 255 && end.peer.tailscaleSsh === false
    ? `\n@${end.peer.name} does not serve Tailscale SSH: hx cp and sync need it there (its hx host's exec plugin carries commands, not transfers)` : ""));

async function checked(deps: Deps, end: End, user: string, argv: string[], what: string): Promise<string> {
  const r = await deps.exec(runAt(end, user, argv));
  if (r.code !== 0) throw failed(end, what, r);
  return r.stdout;
}

const KIND = 'if test -L "$1"; then echo other; elif test -d "$1"; then echo dir; elif test -f "$1"; then echo file; elif test -e "$1"; then echo other; else echo missing; fi';
async function kind(end: End, user: string, deps: Deps): Promise<Kind> {
  const value = (await checked(deps, end, user, ["sh", "-c", KIND, "hx", withoutTrailingSlash(end.path)], "path check")).trim();
  if (value === "dir" || value === "file" || value === "missing" || value === "other") return value;
  throw new HxError(`unexpected path check response from ${label(end)}`);
}

// Nextcloud marks its data directory with .ncdata (.ocdata before 30). Files copied in keep the sender's owner and mode,
// and Nextcloud answers 503 for a folder it cannot read. Prints the data directory that holds the path, if any.
const NEXTCLOUD_DATA = 'dir=$1; until test -d "$dir"; do next=$(dirname -- "$dir"); test "$next" != "$dir" || exit 0; dir=$next; done; dir=$(cd -P -- "$dir" && pwd -P) || exit 0; while :; do if test -e "$dir/.ncdata" || test -e "$dir/.ocdata"; then printf "%s\\n" "$dir"; exit 0; fi; test "$dir" != / || exit 0; dir=$(dirname -- "$dir"); done';
async function refuseNextcloudData(end: End, user: string, deps: Deps) {
  const found = (await checked(deps, end, user, ["sh", "-c", NEXTCLOUD_DATA, "hx", withoutTrailingSlash(end.path)], "Nextcloud data check")).trim();
  if (found) throw new HxError(`${label(end)} is inside the Nextcloud data directory ${JSON.stringify(found)}; nothing was copied. ` +
    "Files written there directly can get the wrong owner, and then Nextcloud cannot open them. Upload through Nextcloud instead " +
    "(where a host serves it: hx nextcloud upload --name <name> --file <file>). To write there anyway (a restore), pass --allow-nextcloud-data", 2);
}

// wc -c, not stat -c: BSD stat on macOS has no -c. BSD wc pads the count with spaces.
const FILE_DIGEST = 'test ! -L "$1" && test -f "$1" && wc -c < "$1" | tr -d " \t" && sha256sum < "$1"';
async function fingerprint(end: End, user: string, deps: Deps): Promise<{ size: string; hash: string }> {
  const result = await checked(deps, end, user, ["sh", "-c", FILE_DIGEST, "hx", end.path], "file verification");
  const match = /^(\d+)\n([a-f0-9]{64})  -\n$/.exec(result);
  if (!match) throw new HxError(`unexpected file verification response from ${label(end)}`);
  return { size: match[1]!, hash: match[2]! };
}

async function hasRsync(end: End, user: string, deps: Deps): Promise<boolean> {
  const r = await deps.exec(runAt(end, user, ["sh", "-c", "command -v rsync >/dev/null"]));
  if (r.code === 0 || r.code === 1) return r.code === 0;
  throw failed(end, "rsync availability check", r);
}

async function rsyncPlan(src: End, dst: End, user: string, deps: Deps): Promise<(options: string[]) => string[]> {
  const same = src.peer === dst.peer;
  const initiator = same || src.peer && dst.peer ? src : { path: "" };
  const remote = same ? undefined : ((src.peer && !dst.peer ? src : dst).peer);
  const remotePath = (path: string) => {
    const target = sshTarget(remote!, user);
    const host = target.slice(user.length + 1);
    return `${user}@${host.includes(":") ? `[${host}]` : host}:${relativeSafe(path)}`;
  };
  const opts: string[] = [];
  if (remote) {
    const remoteInitiator = !!initiator.peer;
    const transport = sshTransport(remote, { strict: remoteInitiator, direct: true });
    if (remoteInitiator) {
      // Direct transfer uses the destination key the client has already learned during its probe.
      // Do not change the source host's known_hosts or delegate the client's SSH credentials.
      const alias = hostKeyAlias(remote);
      const known = await deps.exec(["ssh-keygen", "-F", alias]);
      const keys = known.stdout.split("\n").filter((line) => line && !line.startsWith("#"));
      if (known.code !== 0 || !keys.length) throw new HxError(`no local known_hosts key for ${alias}; connect to it with hx run first`);
      const command = shell(["/usr/bin/printf", "%s\\n", ...keys]).replace(/%/g, "%%");
      transport.push("-o", `KnownHostsCommand=${command}`, "-o", "UserKnownHostsFile=/dev/null", "-o", "GlobalKnownHostsFile=/dev/null");
    }
    opts.push("--secluded-args", `--rsync-path=${HX_SSH_TAG}rsync`, "-e", rsh(transport));
  }
  // Prefix local relative names so literal colons cannot turn them into rsync remote syntax.
  // Secluded arguments bypass the SSH shell, but the remote rsync sender still expands globs.
  const literalRemoteSource = src.path.replace(/[*?\[]/g, (char) => `[${char}]`);
  const paths = [src.peer && remote === src.peer ? remotePath(literalRemoteSource) : relativeSafe(src.path),
    dst.peer && remote === dst.peer ? remotePath(dst.path) : relativeSafe(dst.path)];
  return (options) => runAt(initiator, user, ["rsync", "--archive", ...opts, ...options, "--", ...paths]);
}

export const SYNC_USAGE = "hx sync <src> <dst> [--as <user>] [--checksum] [--exclude <pattern>]... [--dry-run] [--delete --yes [--force] [--no-trash]] [--watch] [--allow-nextcloud-data]";
const usageFor = (mode: Mode) => mode === "sync" ? `usage: ${SYNC_USAGE}\nPaths may be local or @node:/path.\n` : `usage: hx cp <src> <dst> [--as <user>] [--checksum] [--allow-nextcloud-data]\nPaths may be local or @node:/path.\n`;

/** `login` picks the account for the remote endpoints when --as is absent (default root). */
export async function transferCommand(mode: Mode, top: Top, deps: Deps, login: (remotes: Peer[]) => string = () => "root"): Promise<number> {
  const usage = usageFor(mode);
  if (top.globals.help) { deps.out(usage); return 0; }
  let explicit: string | undefined;
  let checksum = false;
  let dry = false;
  let deleting = false;
  let watch = false;
  let force = false;
  let trash = true;
  let allowNextcloud = false;
  const excludes: string[] = [];
  const paths: string[] = [];
  for (let i = 1; i < top.rest.length; i++) {
    const arg = top.rest[i]!;
    if (arg === "--as") explicit = top.rest[++i] ?? "";
    else if (arg === "--checksum") checksum = true;
    else if (arg === "--allow-nextcloud-data") allowNextcloud = true;
    else if (mode === "sync" && arg === "--delete") deleting = true;
    else if (mode === "sync" && arg === "--dry-run") dry = true;
    else if (mode === "sync" && arg === "--watch") watch = true;
    else if (mode === "sync" && arg === "--force") force = true;
    else if (mode === "sync" && arg === "--no-trash") trash = false;
    else if (mode === "sync" && arg === "--exclude") {
      const pattern = top.rest[++i] ?? "";
      if (!pattern || /[\0\n\r]/.test(pattern)) throw new HxError(`invalid --exclude pattern ${JSON.stringify(pattern)}`, 2);
      excludes.push(pattern);
    }
    else if (arg.startsWith("-")) throw new HxError(`unexpected option ${arg}\n${usage.trimEnd()}`, 2);
    else paths.push(arg);
  }
  paths.push(...(top.passthrough ?? []));
  const validUser = (name: string) => /^[a-zA-Z_][a-zA-Z0-9_.-]*[$]?$/.test(name);
  if (top.selector || top.globals.json || top.globals.full || paths.length !== 2 || (explicit !== undefined && !validUser(explicit))) throw new HxError(usage.trimEnd(), 2);
  if (deleting && !top.globals.yes) throw new HxError("--delete requires --yes", 2);
  if (!deleting && (force || !trash)) throw new HxError(`${force ? "--force" : "--no-trash"} only applies to --delete`, 2);
  const [from, to] = paths.map(operand) as [Operand, Operand];
  const peers = from.node || to.node ? (await tailscaleState(deps)).peers : [];
  const selections: { peer: Peer; selector: string; address: string }[] = [];
  function resolve(o: Operand): End {
    if (!o.node) return { path: o.path };
    const peer = selectPeer(peers, o.node, (p) => p);
    if (!peer.online) throw new HxError(`@${peer.name} is offline`);
    selections.push({ peer, selector: o.node, address: sshHost(peer) });
    return { path: o.path, peer: peer.self ? undefined : peer };
  }
  const src = resolve(from);
  let dst = resolve(to);
  const user = explicit ?? login([src.peer, dst.peer].filter((peer): peer is Peer => !!peer));
  if (!validUser(user)) throw new HxError(`invalid login ${JSON.stringify(user)}; pass --as <user>`, 2);
  const [sourceKind, destKind] = await Promise.all([kind(src, user, deps), kind(dst, user, deps)]);
  if (!allowNextcloud) await refuseNextcloudData(dst, user, deps);
  const single = mode === "cp" && sourceKind === "file" && !src.path.endsWith("/");
  if (!single && sourceKind !== "dir") throw new HxError(`expected a ${mode === "sync" ? "directory" : "regular file or directory"} at ${label(src)}`);
  if (destKind === "other" || (!single && destKind === "file")) throw new HxError(`incompatible destination type at ${label(dst)}`);
  if (single) {
    if (destKind === "dir") {
      dst = { ...dst, path: dirPath(dst.path) + basename(src.path) };
      if (!["file", "missing"].includes(await kind(dst, user, deps))) throw new HxError(`expected a file destination at ${label(dst)}`);
    } else if (dst.path.endsWith("/")) throw new HxError(`destination directory does not exist: ${label(dst)}`);
  } else {
    if (mode === "cp" && destKind === "dir" && !src.path.endsWith("/")) {
      dst = { ...dst, path: dirPath(dst.path) + basename(src.path) };
    }
    await checkTrees(src, dst, user, deps, deleting);
  }
  const available = await Promise.all([hasRsync(src, user, deps), hasRsync(dst, user, deps)]);
  // Preserve rsync's receiver-side file-list checks; its remote glob parser cannot reliably quote this case.
  const literalPull = !src.peer || !!dst.peer || !src.path.includes("\\");
  const plan = available.every(Boolean) && literalPull
    ? await rsyncPlan(single ? src : { ...src, path: dirPath(src.path) }, single ? dst : { ...dst, path: dirPath(dst.path) }, user, deps)
    : undefined;
  if (!plan && excludes.length) throw new HxError(`--exclude needs rsync on both endpoints (${literalPull ? "rsync not available on both endpoints" : "literal backslash in remote source"}); the tar fallback copies the whole tree`, 2);
  if (!plan) deps.err(`hx: ${literalPull ? "rsync not available on both endpoints" : "literal backslash in remote source"}; using tar with SHA-256 verification (no resume)\n`);
  const filters = mode === "sync" ? [...INTERNAL.map((name) => `--exclude=/${name}`), ...excludes.map((pattern) => `--exclude=${pattern}`)] : [];
  const options = ["--partial", "--partial-dir=.hx-rsync-partial", "--no-whole-file", ...(checksum ? ["--checksum"] : single ? ["--ignore-times"] : []), ...(deleting ? ["--delete"] : []), ...filters];
  const tree: Tree | undefined = mode === "sync" ? { src, dst, user, deps, excludes, rsync: available as [boolean, boolean] } : undefined;
  async function run(argv: string[], tool: string) {
    if (selections.length) {
      try { await verifySelectedPeers(deps, deps.signal, selections); }
      catch (e) { if (deps.signal.aborted) return; throw e; }
    }
    if (deps.signal.aborted) return;
    const code = await deps.spawn(argv, { stdin: "ignore", onStdout: deps.out, onStderr: deps.err });
    if (!deps.signal.aborted && code !== 0) throw new HxError(`${tool} failed (exit ${code})`);
  }
  do {
    if (deps.signal.aborted) return 130;
    const before = single ? await fingerprint(src, user, deps) : undefined;
    const started = deps.now();
    const trashDir = deleting && trash ? `${TRASH}/${trashStamp(started)}` : "";
    const backup = trashDir ? ["--backup", `--backup-dir=${trashDir}`] : [];
    if (tree && deleting) await guardDelete(tree, { force, dry });
    if (deleting || dry) {
      deps.out(`Dry run: ${label(src)} → ${label(dst)}${deleting ? ` (including deletions${trashDir ? `, moved to ${trashDir}` : ""})` : ""}\n`);
      if (plan) await run(plan([...options, ...backup, "--dry-run", "--itemize-changes", "--stats"]), "rsync");
      else await run(tarPreview(src, dst, user, deleting), "tar preview");
      await deps.flushOutput?.();
    }
    if (!dry && !deps.signal.aborted) {
      if (plan) await run(plan([...options, ...backup, "--info=progress2"]), "rsync");
      else if (before) {
        await run(tarPipe(src, dst, user, ["bash", "-c", RECEIVE_FILE, "hx", dst.path, transferTemp(dst), basename(src.path), before.size, before.hash], true), "verified tar copy");
      } else {
        const digest = await treeDigest(src, user, deps);
        await run(tarPipe(src, dst, user, ["bash", "-c", RECEIVE_TREE, "hx", withoutTrailingSlash(dst.path), transferTemp(dst), digest, deleting ? "yes" : "no", trashDir]), "verified tar copy");
        if (!deps.signal.aborted) deps.out(`Verified file SHA-256 manifest ${digest}\n`);
      }
      if (tree && !deps.signal.aborted) await afterSync(tree, isoSeconds(started));
    }
    if (deps.signal.aborted) return 130;
    if (before) {
      const after = await fingerprint(dst, user, deps);
      if (before.size !== after.size || before.hash !== after.hash) throw new HxError(`size or SHA-256 mismatch at ${label(dst)}`);
      deps.out(`Verified ${after.size} bytes, SHA-256 ${after.hash}\n`);
    }
    if (!watch) return 0;
    const wait = await deps.spawn(["sleep", "2"], { stdin: "ignore" });
    if (deps.signal.aborted) return 130;
    if (wait !== 0) throw new HxError(`watch timer failed (exit ${wait})`);
    await checkTrees(src, dst, user, deps, deleting);
  } while (true);
}

const transferTemp = (dst: End) => dirPath(dirname(dst.path)) + ".hx-transfer.XXXXXXXX";

// Keep the binary stream out of JS; wait for both statuses and forward cancellation to both children.
function pipe(src: End, dst: End, user: string, sender: string[], receiver: string[]): string[] {
  return ["bash", "-c", String.raw`
exec {archive}< <(exec ${shell(runAt(src, user, sender))})
source_pid=$!
${shell(runAt(dst, user, receiver))} <&"$archive" &
dest_pid=$!
exec {archive}<&-
trap 'kill -TERM "$source_pid" "$dest_pid" 2>/dev/null; wait "$source_pid" "$dest_pid"; exit 143' TERM HUP INT
wait "$dest_pid"
dest_status=$?
wait "$source_pid"
source_status=$?
if (( dest_status )); then exit "$dest_status"; fi
exit "$source_status"
`];
}
function tarPipe(src: End, dst: End, user: string, receiver: string[], single = false): string[] {
  const sender = single ? ["tar", "-cf", "-", "-C", dirname(src.path), "--", basename(src.path)] : ["tar", "-cf", "-", "-C", src.path, "."];
  return pipe(src, dst, user, ["env", "-u", "TAR_OPTIONS", ...sender], ["env", "-u", "TAR_OPTIONS", ...receiver]);
}

const PATHS = "find . -mindepth 1 -print0 | LC_ALL=C sort -z";
const TRASH = ".hx-sync-trash";
const MANIFEST_FILE = ".hx-sync-manifest.json";
/** Names at the destination root that hx sync owns: never copied, listed or deleted. */
const INTERNAL = [`${TRASH}/`, MANIFEST_FILE];
const INTERNAL_CASE = `./${TRASH}|./${TRASH}/*|./${MANIFEST_FILE}`;
const PREVIEW_TREE = String.raw`
set -euo pipefail
unset CDPATH
declare -A source
while IFS= read -r -d '' item; do
  source["$item"]=1
  printf 'Will copy %q\n' "$item"
done
if [[ "$2" == yes && -d "$1" ]]; then
  cd -- "$1"
  exec {entries}< <(${PATHS})
  scan=$!
  while IFS= read -r -d '' item; do
    case "$item" in ${INTERNAL_CASE}) continue;; esac
    if [[ -z ${'${source["$item"]+present}'} ]]; then printf 'Will delete %q\n' "$item"; fi
  done <&"$entries"
  wait "$scan"
fi
`;
function tarPreview(src: End, dst: End, user: string, deleting: boolean): string[] {
  return pipe(src, dst, user, ["bash", "-o", "pipefail", "-c", `unset CDPATH; cd -- "$1" && ${PATHS}`, "hx", src.path],
    ["bash", "-c", PREVIEW_TREE, "hx", dst.path, deleting ? "yes" : "no"]);
}

const STAGE = String.raw`
set -euo pipefail
unset CDPATH
export LC_ALL=C
umask 077
tmp=$(mktemp -d -- "$(case "$2" in /*) printf '%s' "$2";; *) printf '%s/%s' "$PWD" "$2";; esac)")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
mkdir -- "$tmp/items"
tar -xf - -C "$tmp/items"
`;
const RECEIVE_FILE = STAGE + String.raw`
file=$tmp/items/$3
if [[ -L "$file" || ! -f "$file" || $(stat -c %s -- "$file") != "$4" || $(sha256sum < "$file") != "$5  -" ]]; then
  echo 'tar payload size or SHA-256 mismatch; destination not replaced' >&2
  exit 1
fi
mv -fT -- "$file" "$1"
`;

// GNU sha256sum escapes paths containing newlines or backslashes and can read them back with --check.
const MANIFEST = 'find . -type f -print0 | LC_ALL=C sort -z | xargs -0r sha256sum --';
const TYPES = String.raw`find . -printf '%y %p\0' | LC_ALL=C sort -z`;
const RECEIVE_TREE = STAGE + String.raw`
(cd -- "$tmp/items"; ${MANIFEST}) > "$tmp/manifest"
actual=$(cd -- "$tmp/items"; (${TYPES}; cat -- "$tmp/manifest") | sha256sum)
if [[ "$actual" != "$3  -" ]]; then
  echo 'tar payload SHA-256 manifest mismatch; destination not changed' >&2
  exit 1
fi
if [[ -L "$1" ]]; then echo 'refusing directory symlink destination' >&2; exit 1; fi
if [[ -d "$1" ]]; then
  if [[ "$4" == yes ]]; then
    (cd -- "$tmp/items"; ${PATHS}) > "$tmp/source"
    (cd -- "$1"; ${PATHS}) > "$tmp/destination"
    comm -z -23 "$tmp/destination" "$tmp/source" | sort -zr > "$tmp/extras"
    # Delete before tar can replace an ancestor with a symlink. Never recurse into an unlisted child.
    # With a trash directory ($5), move files there under the same relative path; empty directories go.
    (cd -- "$1"; while IFS= read -r -d '' item; do
      case "$item" in ${INTERNAL_CASE}) continue;; esac
      if [[ -n "$5" && ( -L "$item" || ! -d "$item" ) ]]; then
        mkdir -p -- "$5/$(dirname -- "$item")"
        mv -- "$item" "$5/$item"
      else
        rm -d -- "$item"
      fi
    done < "$tmp/extras")
  fi
  tar -cf - -C "$tmp/items" . | tar -xf - -C "$1"
else
  mv -T -- "$tmp/items" "$1"
fi
if [[ -s "$tmp/manifest" ]]; then
  (cd -- "$1"; sha256sum --strict --check "$tmp/manifest" >/dev/null)
fi
`;

async function treeDigest(src: End, user: string, deps: Deps): Promise<string> {
  const out = await checked(deps, src, user, ["bash", "-e", "-o", "pipefail", "-c", `unset CDPATH; cd -- "$1"; (${TYPES}; ${MANIFEST}) | sha256sum`, "hx", src.path], "tree fingerprint");
  const match = /^([a-f0-9]{64})  -\n$/.exec(out);
  if (!match) throw new HxError(`unexpected tree fingerprint response from ${label(src)}`);
  return match[1]!;
}

async function checkTrees(src: End, dst: End, user: string, deps: Deps, deleting: boolean) {
  const [sourceKind, destKind] = await Promise.all([kind(src, user, deps), kind(dst, user, deps)]);
  if (sourceKind !== "dir" || (destKind !== "dir" && destKind !== "missing")) throw new HxError("tree transfers require a directory source and directory destination");
  if (src.peer === dst.peer || deleting) {
    const [from, to] = await Promise.all([canonical(src, user, deps), canonical(dst, user, deps)]);
    if (deleting && to === "/") throw new HxError("refusing --delete at the filesystem root", 2);
    if (src.peer === dst.peer && (from === to || to.startsWith(dirPath(from)) || from.startsWith(dirPath(to)))) {
      throw new HxError("source and destination directories overlap on the same node", 2);
    }
  }
}

// Like `realpath -m`, but portable to macOS: resolve the deepest existing ancestor, keep the rest.
const CANONICAL = String.raw`p=$1 rest=
while [ ! -d "$p" ]; do
  case $p in */*) ;; *) p=./$p;; esac
  rest=/${'${p##*/}'}$rest; p=${'${p%/*}'}; [ -n "$p" ] || p=/
done
cd -P -- "$p" && d=$(pwd -P) && case $d in /) printf '%s\n' "${'${rest:-/}'}";; *) printf '%s%s\n' "$d" "$rest";; esac`;
async function canonical(end: End, user: string, deps: Deps): Promise<string> {
  return (await checked(deps, end, user, ["sh", "-c", CANONICAL, "hx", withoutTrailingSlash(end.path)], "path resolution")).slice(0, -1);
}

// ---- sync guardrails: wrong-source guard, delete-trash and the target manifest ----

type Tree = { src: End; dst: End; user: string; deps: Deps; excludes: string[]; rsync: [boolean, boolean] };
type Entry = { path: string; size: number; mtime: string };
type Manifest = { version: 1; syncedAt: string; source: string; excludes: string[]; files: number; bytes: number; entries: Entry[] };

export const TRASH_DAYS = 14;
const COLLAPSE_MIN_FILES = 10;
const DAY_MS = 86_400_000;
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const trashStamp = (ms: number) => isoSeconds(ms).replace(/[-:]/g, "");
const totals = (entries: Entry[]) => ({ files: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0) });
const describe = (t: { files: number; bytes: number }) => `${t.files} file${t.files === 1 ? "" : "s"}, ${t.bytes} bytes`;

const LIST_LINE = /^-\S*\s+(\d+) (\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) (.+)$/;
const unescapeName = (name: string) => name.replace(/\\#([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** Regular files under a directory, as rsync would see them with the same filters; [] when it is missing. */
async function inventory(t: Tree, end: End, rsync: boolean): Promise<Entry[]> {
  const { deps, user } = t;
  if (await kind(end, user, deps) === "missing") return [];
  if (rsync) {
    const filters = [...INTERNAL.map((name) => `--exclude=/${name}`), "--exclude=.hx-rsync-partial/", ...t.excludes.map((pattern) => `--exclude=${pattern}`)];
    const out = await checked(deps, end, user, ["env", "TZ=UTC", "rsync", "--recursive", "--list-only", "--no-human-readable", ...filters, "--", relativeSafe(dirPath(end.path))], "file listing");
    return out.split("\n").flatMap((line) => {
      const m = LIST_LINE.exec(line);
      return m ? [{ path: unescapeName(m[8]!), size: Number(m[1]), mtime: `${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}Z` }] : [];
    });
  }
  const out = await checked(deps, end, user, ["sh", "-c", `cd -- "$1" && find . -type f ! -path './${TRASH}/*' ! -path './${MANIFEST_FILE}' ! -path '*/.hx-rsync-partial/*' -printf '%s %T@ %P\\0'`, "hx", end.path], "file listing");
  return out.split("\0").filter(Boolean).map((record) => {
    const [size, seconds] = record.split(" ", 2) as [string, string];
    const path = record.slice(size.length + seconds.length + 2);
    return { path, size: Number(size), mtime: isoSeconds(Math.floor(Number(seconds)) * 1000) };
  });
}

async function readManifest(t: Tree): Promise<Manifest | "unreadable" | undefined> {
  const r = await t.deps.exec(runAt(t.dst, t.user, ["sh", "-c", 'test -f "$1" || exit 3; cat -- "$1"', "hx", dirPath(t.dst.path) + MANIFEST_FILE]));
  if (r.code === 3) return undefined;
  if (r.code !== 0) throw new HxError(`manifest read failed at ${label(t.dst)} (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
  try {
    const value = JSON.parse(r.stdout) as Manifest;
    return value?.version === 1 && Array.isArray(value.entries) ? value : "unreadable";
  } catch { return "unreadable"; }
}

function drift(recorded: Entry[], current: Entry[]): string[] {
  const before = new Map(recorded.map((e) => [e.path, e]));
  const changes: [string, string][] = [];
  for (const e of current) {
    const old = before.get(e.path);
    before.delete(e.path);
    if (!old) changes.push(["added", e.path]);
    else if (old.size !== e.size || old.mtime !== e.mtime) changes.push(["changed", e.path]);
  }
  for (const path of before.keys()) changes.push(["removed", path]);
  return changes.sort((a, b) => a[1].localeCompare(b[1])).map(([what, path]) => `    ${what.padEnd(8)} ${path}`);
}

/**
 * Refuse a --delete pass that looks like the wrong source: an empty source, a source that collapsed
 * against the target's manifest, or a target edited outside hx sync. --force proceeds; --dry-run reports.
 */
async function guardDelete(t: Tree, opts: { force: boolean; dry: boolean }) {
  const [source, target, recorded] = await Promise.all([inventory(t, t.src, t.rsync[0]), inventory(t, t.dst, t.rsync[1]), readManifest(t)]);
  const problems: string[] = [];
  if (recorded === "unreadable") problems.push(`${MANIFEST_FILE} at ${label(t.dst)} is unreadable; cannot tell whether the target changed outside hx sync`);
  else if (recorded) {
    const changes = drift(recorded.entries, target);
    if (changes.length) {
      problems.push(`the target changed outside hx sync since ${recorded.syncedAt} (${changes.length} file${changes.length === 1 ? "" : "s"}):\n${changes.slice(0, 20).join("\n")}${changes.length > 20 ? `\n    … and ${changes.length - 20} more` : ""}`);
    }
  }
  const have = totals(source);
  const base = recorded && recorded !== "unreadable" ? { ...totals(recorded.entries), what: `its manifest from ${recorded.syncedAt}` } : { ...totals(target), what: "its current contents" };
  const sides = `source ${label(t.src)} has ${describe(have)}; target ${label(t.dst)} has ${describe(base)} (${base.what})`;
  if (have.files === 0) problems.push(`the source is empty: ${sides}`);
  else if (base.files >= COLLAPSE_MIN_FILES && (have.files * 2 < base.files || have.bytes * 2 < base.bytes)) {
    problems.push(`the source has less than half the files or bytes of the target: ${sides}`);
  }
  if (!problems.length) return;
  const list = problems.map((p) => `  - ${p}`).join("\n");
  if (opts.force) t.deps.err(`hx: WARNING: --force given; deleting despite:\n${list}\n`);
  else if (opts.dry) t.deps.err(`hx: WARNING: this --delete would be refused without --force:\n${list}\n`);
  else throw new HxError(`refusing --delete; this looks like the wrong source or a changed target:\n${list}\nCheck both sides, then rerun with --force if the deletions are intended.`);
}

const PURGE = String.raw`test -L "$1/${TRASH}" && exit 0
cd -- "$1/${TRASH}" 2>/dev/null || exit 0
for d in *; do
  case $d in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z)
      if expr "x$d" \< "x$2" >/dev/null; then rm -rf -- "$d" && printf '%s\n' "$d"; fi;;
  esac
done`;

/** After a successful pass: purge trash older than TRASH_DAYS and record what the target now holds. */
async function afterSync(t: Tree, syncedAt: string) {
  const { deps, dst, user } = t;
  const root = withoutTrailingSlash(dst.path);
  const purged = (await checked(deps, dst, user, ["sh", "-c", PURGE, "hx", root, trashStamp(deps.now() - TRASH_DAYS * DAY_MS)], "trash purge")).split("\n").filter(Boolean);
  if (purged.length) deps.out(`Purged ${purged.length} trash folder${purged.length === 1 ? "" : "s"} older than ${TRASH_DAYS} days from ${TRASH}\n`);
  const entries = await inventory(t, dst, t.rsync[1]);
  const source = `${t.src.peer?.name ?? (deps.hostname() || "local")}:${await canonical(t.src, user, deps)}`;
  const manifest: Manifest = { version: 1, syncedAt, source, excludes: t.excludes, ...totals(entries), entries };
  const write = 'umask 022; cat > "$1.tmp" && mv -f -- "$1.tmp" "$1"';
  const r = await deps.exec(runAt(dst, user, ["sh", "-c", write, "hx", dirPath(root) + MANIFEST_FILE]), { stdin: JSON.stringify(manifest, null, 1) + "\n" });
  if (r.code !== 0) throw new HxError(`manifest write failed at ${label(dst)} (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim()}` : ""}`);
}
