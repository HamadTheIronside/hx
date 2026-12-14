// Skills teach discovery, not facts. This check fails when a skill
//   - names an hx command, subcommand or flag that this build's `hx help` does not know,
//   - hardcodes what hx should be asked for instead: a plugin or module command, or a version number.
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

/** `hx ...` commands from shell blocks and inline code, with comments and `sudo` dropped. */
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
  for (const version of text.matchAll(/\bv?\d+\.\d+\.\d+\b/g)) failures.push(`${file}: version "${version[0]}" is hardcoded; ask hx version`);
  for (const command of commands(text)) {
    checked++;
    const all = command.split(/\s+/).slice(1);
    const words = (all.includes("--") ? all.slice(0, all.indexOf("--")) : all).filter((w) => !w.startsWith("@"));
    const word = words[0];
    if (word === undefined || word.startsWith("<")) continue; // `hx @<node>`, or a placeholder such as <module>
    const fail = (why: string) => failures.push(`${file}: \`${command}\`: ${why}`);
    if (plugins.has(word)) { fail(`"${word}" is a plugin; teach hx plugin list / hx plugin show instead`); continue; }
    if (!builtins.has(word)) { fail(`"${word}" is not a built-in command of hx help`); continue; }
    const help = run(["help", word]);
    if (help.code !== 0) { fail(`hx help ${word} exited ${help.code}`); continue; }
    const sub = words[1];
    if (word !== "help" && sub && /^[a-z]+$/.test(sub) && !new RegExp(`hx (\\[[^\\]]*\\] )?${word} ([a-z|]+\\|)?${sub}\\b`).test(help.out)) {
      if (word === "plugin" || /usage: hx [^\n]*\| hx/.test(help.out)) fail(`"${sub}" is not a ${word} subcommand in hx help ${word}`);
    }
    if (word === "help" && sub && !sub.startsWith("<") && !builtins.has(sub)) fail(`"${sub}" is not a built-in command of hx help`);
    for (const flag of words.filter((w) => /^--[a-z]/.test(w)).map((w) => w.split("=")[0]!)) {
      if (!new RegExp(`${flag}\\b`).test(help.out + globalFlags)) fail(`${flag} is not in hx help ${word}`);
    }
  }
}

// The README shows the same agent prompt as the website.
const root = join(import.meta.dir, "..");
const prompt = readFileSync(join(root, "site/src/data/agent.ts"), "utf8").match(/agentPrompt = '(.*)';/)?.[1];
if (!prompt || !readFileSync(join(root, "README.md"), "utf8").includes(`\n${prompt}\n`)) failures.push("README.md: the agent prompt differs from site/src/data/agent.ts");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`skills: ${checked} hx commands are real and nothing is hardcoded (${run(["version"]).out.trim()})`);
