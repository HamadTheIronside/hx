// The real machine behind the logs plugin on macOS: `/usr/bin/log show|stream` as a plain child process, read
// line by line like journalctl on Linux (the same runner: argv, no shell, C locale, killed on abort).
import type { LogsDeps } from "./index.ts";
import { realLogsDeps } from "./io.ts";

export function realDarwinLogsDeps(): LogsDeps {
  return realLogsDeps();
}
