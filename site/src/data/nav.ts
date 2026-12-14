export const repo = 'https://github.com/HamadTheIronside/hx';

/** Site root with a trailing slash. */
export const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');

export const nav = [
  { label: 'Plugins', href: `${base}plugins/` },
  { label: 'Install', href: `${base}install/` },
  { label: 'Docs', href: `${base}docs/` },
  { label: 'Agents', href: `${base}agents/` },
  { label: 'Security', href: `${base}security/` },
  { label: 'FAQ', href: `${base}faq/` },
  { label: 'Blog', href: `${base}blog/` },
];
