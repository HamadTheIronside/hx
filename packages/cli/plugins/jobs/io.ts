// The real machine behind the jobs plugin: one systemctl child per call, argv only (no shell), bounded output,
// killed on abort. The runner is svc's (C locale, no colours or pager); both ship in every build.
import { spawnCapture } from "../svc/io.ts";
import type { JobsDeps } from "./index.ts";

export interface RealJobsOptions {
  run?: JobsDeps["run"];
  /** A fresh deadline of `ms` for one systemctl call. */
  deadline?: JobsDeps["deadline"];
}

export function realJobsDeps(options: RealJobsOptions = {}): JobsDeps {
  return {
    run: options.run ?? spawnCapture,
    deadline: options.deadline ?? ((ms) => AbortSignal.timeout(ms)),
  };
}
