# hx website

Landing page and documentation, built with [Astro](https://astro.build) and
[Starlight](https://starlight.astro.build). Published to
<https://hamadtheironside.github.io/hx/> by
[the Pages workflow](../.github/workflows/pages.yml) for each release.

```sh
cd site
npm ci
npm run dev      # http://localhost:4321/hx/
npm run build    # output in dist/
```

- Landing, plugins, install, security and FAQ: `src/pages/`
- Plugin catalog: generated `src/data/catalog.json`, read by `src/data/plugins.ts`; header links: `src/data/nav.ts`
- Docs: `src/content/docs/docs/`, served under `/hx/docs/`
- Blog posts: `src/content/blog/`, served under `/hx/blog/` with a feed at
  `/hx/blog/rss.xml`. `draft: true` publishes a post with a draft label.
- Logo: imported from `../assets/logo`

The site is served from the `/hx` base path and keeps examples generic. It
describes the release it is built from, with no release-status labels.

The site deploys only from a release tag: the release workflow calls the
[Pages workflow](../.github/workflows/pages.yml), which checks out that tag,
fails if the plugin tables in the plugin reference and the configuration page differ from
the catalog, generates `src/data/catalog.json` from it (`npm run catalog`, run by `dev`
and `build`, needs Bun) and builds with `HX_SITE_VERSION` set to the tag. Never edit the plugin tables or
the plugins page by hand: change the plugin, and the catalog follows.

To publish a site-only change between releases, run the Pages workflow by hand with `ref` set to `main`. The
content comes from `main` and the version shown is still the latest release's:

```sh
gh workflow run pages.yml -f ref=main
```
