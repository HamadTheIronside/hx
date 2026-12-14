# hx website

Landing page and documentation, built with [Astro](https://astro.build) and
[Starlight](https://starlight.astro.build). Published to
<https://hamadtheironside.github.io/hx/> by
[the Pages workflow](../.github/workflows/pages.yml) on every push to `main`
that touches the site.

```sh
cd site
npm ci
npm run dev      # http://localhost:4321/hx/
npm run build    # output in dist/
```

- Landing, plugins, install, security and FAQ: `src/pages/`
- Plugin catalog data: `src/data/plugins.ts`; header links: `src/data/nav.ts`
- Docs: `src/content/docs/docs/`, served under `/hx/docs/`
- Blog posts: `src/content/blog/`, served under `/hx/blog/` with a feed at
  `/hx/blog/rss.xml`. `draft: true` publishes a post with a draft label.
- Logo: imported from `../assets/logo`

The site is served from the `/hx` base path. Keep examples generic, and label
anything that isn't in the newest release with its version and "not released yet".
