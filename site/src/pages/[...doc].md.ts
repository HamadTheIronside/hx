// Every docs page as plain Markdown beside its HTML page (docs/quickstart/ and docs/quickstart.md), for agents.
import type { APIRoute, GetStaticPaths } from 'astro';
import { getCollection } from 'astro:content';

export const getStaticPaths: GetStaticPaths = async () =>
  (await getCollection('docs')).map((page) => ({ params: { doc: page.id }, props: { title: page.data.title, body: page.body } }));

export const GET: APIRoute = ({ props }) =>
  new Response(`# ${props.title}\n\n${props.body}\n`, { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
