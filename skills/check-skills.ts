// Checks that every hx command in the skills is real: each built-in command and its flags must appear in that
// build's `hx help`, and anything else must be an official plugin or a module the skill defines.
// Usage: bun skills/check-skills.ts <path-to-hx-binary>
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const hx = process.argv[2];
if (!hx) throw new Error("usage: bun skills/check-skills.ts <hx binary>");

const run = (args: string[]) => {
  const r = Bun.spawnSync([hx, ...args], { env: { ...process.env, HX_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

const top = run(["help"]).out;
const builtins = new Set([...top.split("\ncommands:\n")[1]!.split("\n\n")[0]!.matchAll(/^ {2}([a-z]+) /gm)].map((m) => m[1]!));
const globalFlags = top.match(/^options:.*$/m)?.[0] ?? "";
const plugins = new Set((JSON.parse(run(["plugin", "list", "--json"]).out) as { plugin: string }[]).map((p) => p.plugin));

/** `hx ...` command lines from shell blocks and inline code, with comments and `sudo` dropped. */
export function commands(markdown: string): string[] {
  const found: string[] = [];
  for (const block of markdown.matchAll(/```sh\n([\s\S]*?)```/g)) {
    for (const line of block[1]!.split("\n")) found.push(line.replace(/\s+#.*$/, ""));
  }
  for (const span of markdown.matchAll(/`([^`\n]+)`/g)) found.push(span[1]!);
  return found.map((c) => c.trim().replace(/^sudo /, "")).filter((c) => /^hx( |$)/.test(c));
}

const failures: string[] = [];
let checked = 0;
for (const name of readdirSync(import.meta.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
  const file = join(import.meta.dir, name, "SKILL.md");
  const text = readFileSync(file, "utf8");
  const modules = new Set([...text.matchAll(/defineModule\("([a-z0-9]+)"/g)].map((m) => m[1]!));
  for (const command of commands(text)) {
    checked++;
    const words = command.split(/\s+/).slice(1).filter((w) => !w.startsWith("@"));
    const word = words[0];
    if (word === undefined) continue;
    const fail = (why: string) => failures.push(`${file}: \`${command}\`: ${why}`);
    if (builtins.has(word)) {
      const help = run(["help", word]);
      if (help.code !== 0) { fail(`hx help ${word} exited ${help.code}`); continue; }
      const sub = words[1];
      if (sub && /^[a-z]+$/.test(sub) && !new RegExp(`hx (\\[[^\\]]*\\] )?${word} ([a-z|]+\\|)?${sub}\\b`).test(help.out)) {
        if (["plugin", "help"].includes(word) || /usage: hx [^\n]*\| hx/.test(help.out)) fail(`"${sub}" is not a ${word} subcommand in hx help ${word}`);
      }
      for (const flag of words.filter((w) => /^--[a-z]/.test(w)).map((w) => w.split("=")[0]!)) {
        if (!new RegExp(`${flag}\\b`).test(help.out + globalFlags)) fail(`${flag} is not in hx help ${word}`);
      }
    } else if (!plugins.has(word) && !modules.has(word)) {
      fail(`"${word}" is not a built-in command, an official plugin or a module defined in the skill`);
    }
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`skills: ${checked} hx commands match ${run(["version"]).out.trim()}`);
