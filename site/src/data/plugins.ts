// The official plugin catalog, generated from the catalog compiled into hx at the tag this site is built from
// (`npm run catalog`, which runs packages/cli/scripts/plugin-catalog.ts). Nothing here is written by hand.
import items from './catalog.json';
import { repo } from './nav';
import { ref } from './release';

export type Risk = 'read-only' | 'mutating' | 'sensitive';

export interface Plugin {
  name: string;
  summary: string;
  risk: Risk;
  commands: string[];
  defaultOn: boolean;
  enable: string;
  changelog: string;
}

export const plugins = items as Plugin[];
export const changelogUrl = (p: Plugin) => `${repo}/blob/${ref}/${p.changelog}`;
