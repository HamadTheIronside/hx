// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const repo = 'https://github.com/HamadTheIronside/hx';

export default defineConfig({
  site: 'https://hamadtheironside.github.io',
  base: '/hx',
  // Pages that moved.
  redirects: {
    '/docs/plugins': '/hx/plugins/',
    '/docs/writing-a-module': '/hx/docs/writing-a-plugin/',
    '/blog/hx-is-going-open-source': '/hx/blog/hx-introduction/',
    '/blog/hx-0-2-0': '/hx/blog/hx-introduction/',
  },
  integrations: [
    starlight({
      title: 'hx',
      description: 'One command line for every node on your tailnet.',
      logo: { light: '../assets/logo/logo.svg', dark: '../assets/logo/logo-dark.svg' },
      social: [{ icon: 'github', label: 'GitHub', href: repo }],
      editLink: { baseUrl: `${repo}/edit/main/site/` },
      favicon: '/favicon.svg',
      components: { SocialIcons: './src/components/SocialIcons.astro' },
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
        { label: 'Writing a plugin', slug: 'docs/writing-a-plugin' },
        { label: 'Host setup', slug: 'docs/host-setup' },
        { label: 'Environment setup', slug: 'docs/environment' },
        { label: 'Network and identity', slug: 'docs/network' },
        { label: 'Troubleshooting', slug: 'docs/troubleshooting' },
        { label: 'Configuration', slug: 'docs/configuration' },
        { label: 'Plugin reference', slug: 'docs/plugin-reference' },
        { label: 'Updates', slug: 'docs/updates' },
        { label: 'CLI reference', slug: 'docs/cli-reference' },
        { label: 'SDK reference', slug: 'docs/sdk-reference' },
        {
          label: 'hx',
          items: [
            { label: 'Plugins', link: '/plugins/' },
            { label: 'Install', link: '/install/' },
            { label: 'Agent setup', link: '/agents/' },
            { label: 'Security', link: '/security/' },
            { label: 'FAQ', link: '/faq/' },
            { label: 'Blog', link: '/blog/' },
          ],
        },
      ],
    }),
  ],
});
