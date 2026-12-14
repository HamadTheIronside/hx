import rss from '@astrojs/rss';
import type { APIRoute } from 'astro';
import { base } from '../../data/nav';
import { getPosts } from '../../data/blog';

export const GET: APIRoute = async ({ site }) =>
  rss({
    title: 'hx blog',
    description: 'Posts about hx.',
    site: new URL(`${base}blog/`, site),
    items: (await getPosts()).map(({ id, data }) => ({
      title: data.draft ? `[Draft] ${data.title}` : data.title,
      description: data.description,
      pubDate: data.date,
      link: `${base}blog/${id}/`,
    })),
  });
