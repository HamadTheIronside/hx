import { getCollection } from 'astro:content';

/** Blog posts, newest first. */
export const getPosts = async () =>
  (await getCollection('blog')).sort((a, b) => b.data.date.getTime() - a.data.date.getTime());

export const isoDate = (date: Date) => date.toISOString().slice(0, 10);
