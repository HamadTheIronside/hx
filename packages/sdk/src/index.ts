/** Plain JSON Schema, including optional display hints. */
export type Schema = Record<string, unknown>;

export interface HxExtension {
  /** The call changes nothing, whatever the method. */
  readOnly: boolean;
  /** `read`, `actions`, ... (informational on the light host: every accepted caller is the owner). */
  scope: string;
  confirm?: boolean;
  confirmToken?: string;
}

/** Operator identity and cancellation stay under host control. */
export interface OperatorContext {
  home: string;
  now: number;
  signal: AbortSignal;
  exec(argv: string[], options?: { env?: Record<string, string>; signal?: AbortSignal; stdin?: string }): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface ProcedureContext {
  /** Available only to configured operator-only procedures on the operator node. */
  runOperator?: <T>(work: (operator: OperatorContext) => Promise<T>) => Promise<T>;
  url: URL;
  request: Request;
  node: string;
  peer: string;
  otherWrites: () => number;
}

export interface Procedure {
  operatorOnly?: boolean;
  module: string;
  action: string;
  summary: string;
  method: "GET" | "POST";
  query?: Record<string, Schema>;
  requiredQuery?: string[];
  body?: Schema;
  stream?: boolean;
  path: string;
  hx: HxExtension;
  /** JSON Schema of the 200 body, with `x-hx-format` / `x-hx-summary` hints. */
  response: Schema;
  handler: (ctx: ProcedureContext) => Promise<unknown>;
}

export const defineProcedure = <P extends Procedure>(p: P): P => p;

/** Give every procedure the same module name. The host validates the combined registry. */
export function defineModule<M extends string, P extends Omit<Procedure, "module">>(module: M, procedures: P[]) {
  return procedures.map(procedure => ({ ...procedure, module }));
}
