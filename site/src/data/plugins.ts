// The official plugin catalog. `released` plugins are in the newest release; `unreleased` ones are on main
// and not released yet, so they run only in a build from source. Risk matches what `hx plugin list` prints.
import { repo } from './nav';
import { statusLabel } from './release';

export type Risk = 'read-only' | 'mutating' | 'sensitive';
export type Status = 'released' | 'unreleased';

export interface Plugin {
  name: string;
  description: string;
  commands: string;
  risk: Risk;
  status: Status;
  enable: string;
  guard?: string;
  /** Date heading of the latest changelog entry. */
  changed: string;
}

export const changelog = (name: string) => `${repo}/blob/main/packages/cli/modules/${name}/CHANGELOG.md`;

export const plugins: Plugin[] = [
  { name: 'disk', description: 'Filesystems, pools and physical disks.', commands: 'disk usage', risk: 'read-only', status: 'released', enable: 'On by default', changed: '2026-12-14' },
  { name: 'specs', description: 'Hardware inventory of a node.', commands: 'specs collect', risk: 'read-only', status: 'unreleased', enable: 'On by default', guard: 'Serial numbers and MAC addresses are redacted unless you ask with --reveal.', changed: '2026-12-14' },
  { name: 'gpu', description: 'GPU model, driver and live use.', commands: 'gpu devices', risk: 'read-only', status: 'unreleased', enable: 'On by default', guard: 'Never wakes a suspended card.', changed: '2026-12-14' },
  { name: 'health', description: 'Load, memory, filesystems, failed units, clock and pending reboot.', commands: 'health check', risk: 'read-only', status: 'unreleased', enable: 'On by default', changed: '2026-12-14' },
  { name: 'logs', description: 'Read and follow the journal of units you allow.', commands: 'logs read · follow', risk: 'read-only', status: 'unreleased', enable: 'On by default, reads nothing until units are listed', guard: 'Journals can hold secrets. Redaction is pattern matching, so allow units deliberately.', changed: '2026-12-14' },
  { name: 'power', description: 'Suspend, reboot or power off a node.', commands: 'power plan · apply', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable power', guard: 'Preview first, then a one-time token. Suspend only unless you allow more.', changed: '2026-12-14' },
  { name: 'wake', description: 'Wake-on-LAN from a node that stays on.', commands: 'wake targets · send', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable wake', guard: 'Only the machines you list. Callers never supply a MAC address.', changed: '2026-12-14' },
  { name: 'gap', description: 'Note missing hx features in a local file on the host.', commands: 'gap add · list · show · close', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable gap', changed: '2026-12-14' },
  { name: 'svc', description: 'List, inspect, start, stop and restart systemd services.', commands: 'svc list · status · start · stop · restart', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable svc', guard: 'Changes only the units you list; the list starts empty. Any unit can be inspected.', changed: '2026-12-14' },
  { name: 'docker', description: 'Containers, topology and redacted logs; start, stop or restart allowed containers.', commands: 'docker containers · topology · logs · action', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable docker', guard: 'Changes only the containers you list; the list starts empty. Reads show every container to any admitted caller.', changed: '2026-12-14' },
  { name: 'jobs', description: 'systemd timers: schedule, last run and result; run an allowed timer now.', commands: 'jobs list · status · run', risk: 'mutating', status: 'unreleased', enable: 'hx plugin enable jobs', guard: 'Runs only the timers you list, and only idle oneshot services. Never retried.', changed: '2026-12-14' },
  { name: 'secrets', description: 'Set and remove encrypted secrets on one operator host; check their expiry dates.', commands: 'secrets list · check · set · rm · expiry', risk: 'sensitive', status: 'unreleased', enable: 'By hand only, with all its settings', guard: 'Write-only: no command returns a value. Node owner only; every call audited.', changed: '2026-12-14' },
  { name: 'audit', description: 'Read the host’s audit log: secret calls and refusals, newest first.', commands: 'audit list', risk: 'sensitive', status: 'unreleased', enable: 'hx plugin enable audit', guard: 'Node owner only, with a fresh whois per call. Never sent to @all.', changed: '2026-12-14' },
];

export const statusText: Record<Status, string> = {
  released: `released · ${statusLabel.released}`,
  unreleased: statusLabel.unreleased,
};
