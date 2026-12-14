// Shell completion stubs: each asks the installed hx for candidates.
import { HxError } from "./tailnet-inventory.ts";
import type { SHELLS } from "./global-syntax.ts";

const STUBS = {
  bash: `# hx bash completion
_hx() {
  mapfile -t COMPREPLY < <(command hx __complete bash "$COMP_CWORD" -- "\${COMP_WORDS[@]}")
}
complete -F _hx hx
`,
  zsh: `#compdef hx
local -a candidates
candidates=("\${(@f)$(command hx __complete zsh "$((CURRENT - 1))" -- "\${words[@]}")}")
(( \${#candidates} )) && compadd -a candidates
`,
  fish: `# hx fish completion
function __hx_complete
    set -l words (commandline -opc)
    set -l current (commandline -ct)
    command hx __complete fish (count $words) -- $words "$current"
end
complete -c hx -f -a '(__hx_complete)'
`,
} as const satisfies Record<typeof SHELLS[number], string>;

export function isShell(shell: string): shell is keyof typeof STUBS {
  return Object.hasOwn(STUBS, shell);
}

export function generateCompletion(shell: string): string {
  if (!isShell(shell)) throw new HxError(`unknown shell "${shell}" (bash, zsh, fish)`, 2);
  return STUBS[shell];
}
