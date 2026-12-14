// The agent guide as plain Markdown: skills/hx-setup/SKILL.md without its frontmatter.
import type { APIRoute } from 'astro';
import skill from '../../../skills/hx-setup/SKILL.md?raw';

export const GET: APIRoute = () =>
  new Response(skill.replace(/^---\n[\s\S]*?\n---\n\n?/, ''), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
