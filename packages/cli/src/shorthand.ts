// `logs` and `svc` shorthands, shared by the fleet and public clients. Syntax only: the result is argv for the
// contract parser, never a request.
export const logRead = "read";
export const logFollow = "follow";
export const followFlag = "-f";
export const linesFlag = "-n";
export const logFlagAliases: ReadonlyMap<string, string> = new Map([[linesFlag, "--lines"]]);
// These consume the next token even when it is a shorthand flag (e.g. --grep -f).
const logValueFlags = ["--lines", "--unit", "--since", "--grep", "--priority"];

/** Leading bare words become `--field=value`, in order, until the first flag. */
export function positional(input: string[], fields: readonly string[], flagPrefix = "-"): string[] {
  const rest = [...input];
  const result = [];
  for (const field of fields) {
    if (!rest[0] || rest[0].startsWith(flagPrefix)) break;
    result.push(`--${field}=${rest.shift()!}`);
  }
  return [...result, ...rest];
}

/** `[read|follow] [unit] [-f] [-n N] [flags]` as `[action, ...flags]`. */
export function logsArgs(args: readonly string[]): [action: string, ...flags: string[]] {
  const explicit = args[0] === logRead || args[0] === logFollow;
  let action = explicit ? args[0]! : logRead;
  const input = args.slice(explicit ? 1 : 0);
  const unit = input[0] && !input[0].startsWith("-") ? input.shift() : undefined;
  const flags = unit ? [`--unit=${unit}`] : [];
  for (let i = 0; i < input.length; i++) {
    const arg = input[i]!;
    if (arg === followFlag) { action = logFollow; continue; }
    const flag = logFlagAliases.get(arg) ?? arg;
    flags.push(flag);
    if (logValueFlags.includes(flag) && input[i + 1] !== undefined) flags.push(input[++i]!);
  }
  return [action, ...flags];
}

/** `<action> [unit]` (or `list [pattern]`) as `[action, ...flags]`. */
export const svcArgs = (action: string, flags: string[]): string[] =>
  [action, ...positional(flags, [action === "list" ? "pattern" : "unit"])];
