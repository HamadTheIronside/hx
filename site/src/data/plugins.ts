// The official plugin catalog as planned. Nothing here is installable yet.
export type Risk = 'read-only' | 'mutating' | 'sensitive';
export type Status = 'building' | 'planned';

export interface Plugin {
  name: string;
  description: string;
  risk: Risk;
  status: Status;
  guard?: string;
}

export const plugins: Plugin[] = [
  { name: 'disk', description: 'Filesystems, pools and physical disks.', risk: 'read-only', status: 'building' },
  { name: 'specs', description: 'Hardware inventory of a node.', risk: 'read-only', status: 'planned' },
  { name: 'gpu', description: 'What the GPU is doing.', risk: 'read-only', status: 'planned' },
  { name: 'logs', description: 'Read journal lines from units you allow.', risk: 'sensitive', status: 'planned', guard: 'Logs can contain secrets, so units are allowlisted.' },
  { name: 'svc', description: 'Inspect, restart or stop units you allow.', risk: 'mutating', status: 'planned', guard: 'Only allowlisted units. No arbitrary unit names.' },
  { name: 'power', description: 'Suspend, reboot or shut down a node.', risk: 'mutating', status: 'planned', guard: 'Enabled per node, never by default.' },
  { name: 'wake', description: 'Wake a sleeping machine from a node that stays on.', risk: 'mutating', status: 'planned', guard: 'Only the machines you list.' },
  { name: 'secrets', description: 'Set and remove encrypted secrets on one operator host.', risk: 'sensitive', status: 'planned', guard: 'Write-only: no command returns a value. Needs a named owner.' },
];

export const statusText: Record<Status, string> = {
  building: 'first up · unpublished',
  planned: 'planned',
};
