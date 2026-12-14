// Wire types of the `gap` plugin: a feature gap the owner noted on one host.
export type GapStatus = "open" | "closed";

export interface Gap {
  /** UUID; show and close also take a unique prefix of at least 4 characters. */
  id: string;
  title: string;
  detail?: string;
  /** The hx command line that was missing or fell short. */
  command?: string;
  status: GapStatus;
  /** Epoch milliseconds. */
  createdAt: number;
  closedAt?: number;
  resolution?: string;
}

export interface GapList { gaps: Gap[] }

/** On-disk store: a versioned JSON document. */
export interface GapFile { version: 1; gaps: Gap[] }

export const LIMITS = { title: 200, detail: 4000, command: 500, resolution: 1000, gaps: 10_000, prefix: 4 } as const;
