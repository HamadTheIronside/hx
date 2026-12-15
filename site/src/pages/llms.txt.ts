// The index for agents (https://llmstxt.org), built from the docs collection so it lists exactly the pages that exist.
import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { base, repo } from '../data/nav';
import { ref } from '../data/release';

export const GET: APIRoute = async ({ site }) => {
  const url = (path: string) => new URL(`${base}${path}`, site).href;
  const raw = `${repo.replace('github.com', 'raw.githubusercontent.com')}/${ref}`;
  const docs = (await getCollection('docs')).sort((a, b) => a.id.localeCompare(b.id));
  const text = `# hx

> One command line for every node on your tailnet. Linux and macOS machines run a small host that advertises typed commands, and one CLI discovers and calls them over Tailscale.

hx describes itself: run \`hx help\`, \`hx help <command>\`, \`hx <plugin> <action> --help\` and \`hx plugin show <name>\` for this build's commands, flags, plugins and settings. Where these pages differ from that, hx wins.

## Start here

- [Agent guide](${url('agents.md')}): install, set up and operate hx for a user

## Docs

${docs.map((d) => `- [${d.data.title}](${url(`${d.id}.md`)})${d.data.description ? `: ${d.data.description}` : ''}`).join('\n')}

## Writing plugins

- [SDK README](${raw}/packages/sdk/README.md): the package your own plugins are written with
- [Examples](${raw}/packages/cli/examples/README.md): tested host configs, plugins and MCP client entries

## Optional

- [Install](${url('install/')})
- [Trust model](${url('security/')})
- [Source](${repo})
`;
  return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
