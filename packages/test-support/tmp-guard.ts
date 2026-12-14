// Temp-file guard, preloaded by every workspace's bunfig.toml (`bun test`).
//
// The run gets its own empty TMPDIR (a fresh directory on tmpfs, /dev/shm, where it exists: the notify outbox and ledgers
// fsync on every write, and a busy disk turns hundreds of fsyncs into seconds against Bun's per-test timeout; otherwise under
// the real TMPDIR), so
// `os.tmpdir()` and every `mkdtemp(join(tmpdir(), ...))` in a test or in code
// under test lands inside it. When the run is over the directory must be empty:
// whatever a test left behind fails the run (listing the names) and is removed
// either way. Scoping to a private directory, not a before/after snapshot of
// the shared TMPDIR, keeps it exact while other processes write there too.
// A killed run's dir is removed by the next run (see below). A test that needs a directory: `mkdtemp` it and `rm` it in afterEach/afterAll
// (see `tempDirs` in server/test-support/env.ts).
import { afterAll, setDefaultTimeout } from 'bun:test'
import { accessSync, constants, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const memoryFs = () => {
	try { accessSync('/dev/shm', constants.W_OK | constants.X_OK); return statSync('/dev/shm').isDirectory() ? '/dev/shm' : null } catch { return null }
}
// A workspace started from another one (the server's tests spawn nothing, but a child `bun test` would) keeps the parent's base.
const real = process.env.HX_TEST_REAL_TMPDIR ?? tmpdir()
const base = process.env.HX_TEST_TMP_BASE ?? memoryFs() ?? real
// The owner's pid is in the name, so a later run can tell a dir of a killed run from one a live run is using.
const PREFIX = 'hx-test-run-'
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
// Stale dirs of killed runs (SIGKILL, power loss): older than 1 h and no live owner. Names without a pid (older guard) have no owner.
for (const dir of [base, real]) {
	try {
		for (const name of readdirSync(dir)) {
			if (!name.startsWith(PREFIX)) continue
			const owner = Number(/^(\d+)-/.exec(name.slice(PREFIX.length))?.[1])
			if (owner && alive(owner)) continue
			try { if (Date.now() - statSync(join(dir, name)).mtimeMs > 3_600_000) rmSync(join(dir, name), { recursive: true, force: true }) } catch {}
		}
	} catch {}
}
const root = mkdtempSync(join(base, `${PREFIX}${process.pid}-`))
process.env.HX_TEST_REAL_TMPDIR = real
process.env.TMPDIR = root

// Bun's default is 5 s per test and bunfig.toml has no key for it (Bun 1.4). Nothing here sleeps, polls or reads the wall clock;
// this only keeps a starved machine from failing a test that is merely slow (a hung test still fails, after 30 s).
setDefaultTimeout(30_000)

const remove = () => rmSync(root, { recursive: true, force: true })

afterAll(() => {
	const left = readdirSync(root)
	remove()
	if (left.length > 0) throw new Error(`tests left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in TMPDIR: ${left.join(', ')}`)
})
process.on('exit', remove)
// A terminated run (Ctrl-C, timeout kill) still removes its dir; the exit handler does the rest.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { remove(); process.exit(128) })
