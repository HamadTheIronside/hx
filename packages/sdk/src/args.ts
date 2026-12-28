// Command-line words, as hx's own shorthands read them.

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
