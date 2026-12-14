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

- Landing page: `src/pages/index.astro`
- Docs: `src/content/docs/docs/`, served under `/hx/docs/`
- Logo: imported from `../assets/logo`

The site is served from the `/hx` base path. Keep examples generic, and label
anything that isn't shipped as unpublished or planned.
