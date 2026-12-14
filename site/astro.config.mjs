// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const repo = 'https://github.com/HamadTheIronside/hx';

export default defineConfig({
  site: 'https://hamadtheironside.github.io',
  base: '/hx',
  integrations: [
    starlight({
      title: 'hx',
      description: 'One command line for every node on your tailnet.',
      logo: { light: '../assets/logo/logo.svg', dark: '../assets/logo/logo-dark.svg' },
      social: [{ icon: 'github', label: 'GitHub', href: repo }],
      editLink: { baseUrl: `${repo}/edit/main/site/` },
      favicon: '/favicon.svg',
      customCss: [
        '@fontsource-variable/space-grotesk',
        '@fontsource-variable/jetbrains-mono',
        './src/styles/docs.css',
      ],
      // Dark unless the reader has picked a theme. Runs before Starlight's theme script.
      head: [
        {
          tag: 'script',
          content:
            "try{if(localStorage.getItem('starlight-theme')===null)localStorage.setItem('starlight-theme','dark')}catch{}",
        },
      ],
      sidebar: [
        { label: 'Overview', slug: 'docs' },
        { label: 'Quickstart', slug: 'docs/quickstart' },
        { label: 'Concepts', slug: 'docs/concepts' },
        { label: 'Writing a module', slug: 'docs/writing-a-module' },
        { label: 'Plugins', slug: 'docs/plugins', badge: { text: 'Planned', variant: 'caution' } },
      ],
    }),
  ],
});
