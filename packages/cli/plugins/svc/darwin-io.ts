// The real machine behind svc on macOS: svc's launchctl runner (argv only, bounded output, killed on abort) and the
// host user's id. Nothing runs at import; the id is read when the deps are built.
import type { SvcDarwinDeps } from "./darwin.ts";
import { realSvcDeps, type RealSvcOptions } from "./io.ts";

export interface RealDarwinSvcOptions extends RealSvcOptions {
  /** The host user's id; default this process's. */
  uid?: number;
}

export function realDarwinSvcDeps(options: RealDarwinSvcOptions = {}): SvcDarwinDeps {
  return { ...realSvcDeps(options), uid: options.uid ?? process.getuid?.() ?? -1 };
}
