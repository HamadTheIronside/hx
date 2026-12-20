// The real dependencies behind the inbox plugin: the folder store (in the host's state directory or a configured
// one) or a WebDAV folder.
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as z from "zod/mini";
import type { InboxDeps } from "./index.ts";
import { folderStore } from "./store.ts";
import { webdavStore } from "./webdav.ts";

const path = () => z.string().check(z.refine(p => isAbsolute(p) && !p.includes("\0")));
const webUrl = (value: string) => {
  try {
    const url = new URL(value);
    // A credential never belongs in the address: it would reach config files, errors and logs.
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
};
const Settings = z.strictObject({
  store: z.optional(z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("folder"), path: path() }),
    z.strictObject({ type: z.literal("webdav"), url: z.string().check(z.refine(webUrl)),
      username: z.string().check(z.regex(/^[^:\p{Cc}]+$/u)), passwordFile: path(), allowHttp: z.optional(z.boolean()) })
      // Basic auth over plain http sends the password unencrypted, so it has to be asked for.
      .check(z.refine(s => !webUrl(s.url) || new URL(s.url).protocol === "https:" || s.allowHttp === true)),
  ])),
});
export type InboxSettings = z.infer<typeof Settings>;

/** `$XDG_STATE_HOME/hx/<name>`, else `~/.local/state/hx/<name>`. No IO. */
export function defaultInboxDir(env: Record<string, string | undefined> = process.env, home = homedir(), name = "inbox") {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local/state");
  return join(state, "hx", name);
}

/** Uploads up to this size are checked and added before the answer; larger ones answer `checking` first. */
const SYNC_BYTES = 64 * 1024 * 1024;

const EXPECTED = 'expected {}, {"store": {"type": "folder", "path": "/absolute/folder"}} or {"store": {"type": "webdav", ' +
  '"url": "https://…", "username": "…", "passwordFile": "/absolute/file"}} (plain http also needs "allowHttp": true)';

/** Nothing is read or created until a handler runs. */
export function realInboxDeps(settings: unknown = {}): InboxDeps {
  const parsed = z.safeParse(Settings, settings);
  // Never the value: a mistyped setting may hold a password.
  if (!parsed.success) throw new Error(EXPECTED);
  const wanted = parsed.data.store;
  const store = wanted?.type === "webdav"
    ? webdavStore({ ...wanted, spool: join(defaultInboxDir(process.env, homedir(), "inbox-webdav"), createHash("sha256").update(wanted.url).digest("hex").slice(0, 16)) })
    : folderStore(wanted?.path ?? defaultInboxDir());
  return { store, now: Date.now, wait: Bun.sleep, id: randomUUID, syncBytes: SYNC_BYTES };
}
