// The site's one source for release status: GitHub. `released` is the tag of the newest GitHub release of this
// repository, read at build time (Pages rebuilds when a release is published). Work on main has no version until it
// is tagged, so it is labelled by branch, not by number. "Added in X" markers in pages are history and stay literal.
// Offline builds can set HX_SITE_RELEASE=vX.Y.Z.
import { repo } from './nav';

async function latestTag(): Promise<string> {
  const override = process.env.HX_SITE_RELEASE;
  if (override) return override;
  const slug = repo.replace(/^https:\/\/github\.com\//, '');
  const token = process.env.GITHUB_TOKEN;
  const res = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) throw new Error(`site: cannot read the latest release of ${slug} (HTTP ${res.status}); set HX_SITE_RELEASE to build offline`);
  return ((await res.json()) as { tag_name: string }).tag_name;
}

const tag = await latestTag();
if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$/.test(tag)) throw new Error(`site: the latest release tag ${tag} is not vX.Y.Z`);

/** The newest release's version, without the `v`. */
export const released = tag.slice(1);
export const statusLabel = { released: tag, unreleased: 'main · not released yet' } as const;
