# inbox plugin changelog

The `inbox` official plugin (`inbox.add`, `inbox.upload`, `inbox.upload-status`,
`inbox.list`, `inbox.show`, `inbox.get`, `inbox.rm`, `inbox.clear`).
Until it is released on its own, its version is the hx build version
(`YYYY.MM.DD-<sha>`); each heading below is the date part of the first build
that carries the change.

## 2026.12.20

- Official plugin `inbox`, opt-in and mutating: one place on a host for texts and
  files. `hx inbox add "text"`, `… | hx inbox add - --yes`,
  `hx inbox add --file ./scan.pdf`, then `hx inbox list|show|get|rm|clear`.
- Stores a plain folder, `$XDG_STATE_HOME/hx/inbox` by default or
  `settings.inbox.store = {"type": "folder", "path": "/srv/inbox"}`: every item is
  a real file under `items/`, and `inbox.json` holds only metadata
  (`inbox.previous.json` keeps the version before the last change).
- Or a WebDAV folder, made for Nextcloud:
  `settings.inbox.store = {"type": "webdav", "url": …, "username": …, "passwordFile": …}`.
  The password is read from its file, never from the config. The index is replaced
  only if unchanged (`If-Match`; 412 and 423 are retried, then 409). Files over
  10 MiB use chunked upload and are read back and compared; nothing is overwritten.
- An invalid or missing index is refused (503 `index_invalid`) and nothing is
  changed.
- The sender makes the item ID, so sending the same item again adds nothing.
  Uploads resume, `get` honours `Range`, and unfinished uploads stay until
  `rm` of their ID or `clear --all`.
- No size, count or age limit. Text over 256 KiB from stdin is sent as a `.txt`
  file automatically.
- `add`, `upload`, `rm` and `clear` are audited with caller, item ID and outcome,
  never text, titles or filenames.
