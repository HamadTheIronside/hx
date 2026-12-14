// The site's one source for current release status. `next` is the version on main: packages/cli/package.json,
// which the release tag must match and the SDK shares. `released` is the newest tagged release; bump it after a
// tag (it equals `next` once that version is out). "Added in X" markers in pages are history and stay literal.
import cli from '../../../packages/cli/package.json';

export const next: string = cli.version;
export const released = '0.1.0';
export const isOut = next === released;
export const statusLabel = { released: `v${released}`, unreleased: `${next} · not released yet` } as const;
