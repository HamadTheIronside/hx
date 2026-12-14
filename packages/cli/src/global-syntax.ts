export const globalSyntax = {
  json: "--json", full: "--full", yes: "--yes", help: "--help", maxBytes: "--max-bytes",
} as const;
export const SHELLS = ["bash", "zsh", "fish"] as const;
export const SSH_VALUE_FLAGS: readonly string[] = ["-l", "-L", "-R"];
export const ENGINEERING_COORDINATOR_COMMAND = '__engineering-coordinator';
