import { siteStamp } from './format';
import { SPECS_SECTIONS, type Specs, type SpecRow, type SpecValue } from '../plugins/specs/wire';

export type Report = { nodes: { node: string; error?: string; skipped?: true; inventory?: Specs; baselineAt?: number;
  changes?: (Pick<SpecRow, 'id' | 'kind'> & { section: string; change: string; before?: SpecRow['values']; after?: SpecRow['values'] })[] }[] };
const report = (value: unknown) => value && typeof value === 'object' && 'nodes' in value && Array.isArray(value.nodes) ? value as Report : undefined;
export const specsHasErrors = (value: unknown) => report(value)?.nodes.some(node => node.error && !node.skipped) === true;
/** A hardware inventory as a host answers it. */
export const isSpecs = (value: unknown): value is Specs => {
  const s = value as Partial<Specs> | null;
  return !!s && typeof s.node === 'string' && typeof s.collectedAt === 'number' && !!s.sections && typeof s.sections === 'object'
    && Object.values(s.sections).every((section) => Array.isArray(section?.rows) && Array.isArray(section.notes) && section.rows.every((r) => !!r?.values));
};
const display = (key: string, value: SpecValue): string => {
  if (Array.isArray(value)) return value.join(', ') || 'none';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number' && key.endsWith('Bytes')) {
    let size = value, i = 0;
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
    return `${Number(size.toPrecision(4))} ${units[i]}`;
  }
  if (typeof value === 'number' && key.endsWith('MTs')) return `${value} MT/s`;
  return String(value);
};
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
export function renderSpecs(value: unknown, timeZone?: string): string | undefined {
  const r = report(value);
  return r?.nodes.filter(n => !n.skipped).map(n => {
    const lines = [`== ${n.node} ==`];
    if (n.error) lines.push(n.error);
    if (n.changes) {
      lines.push(n.baselineAt === undefined ? 'No previous snapshot' : `Compared with ${siteStamp(n.baselineAt, timeZone)}`);
      if (!n.changes.length && n.baselineAt !== undefined) lines.push('No hardware changes');
      for (const c of n.changes) {
        lines.push(`  ${c.change}: ${c.section} / ${c.kind} ${c.id}`);
        for (const [k,v] of Object.entries(c.before ?? {})) lines.push(`    - ${k}: ${display(k,v)}`);
        for (const [k,v] of Object.entries(c.after ?? {})) lines.push(`    + ${k}: ${display(k,v)}`);
      }
      return lines.map(clean).join('\n');
    }
    if (n.inventory) for (const name of SPECS_SECTIONS) {
      const s = n.inventory.sections[name];
      if (!s) continue;
      lines.push('', name.toUpperCase());
      for (const note of s.notes) lines.push(`  ${note}`);
      if (!s.rows.length && s.complete) lines.push('  None exposed');
      for (const r of s.rows) {
        lines.push(`  ${r.kind} · ${r.id}`);
        for (const [k,v] of Object.entries(r.values)) lines.push(`    ${k}: ${display(k,v)}`);
      }
    }
    return lines.map(clean).join('\n');
  }).join('\n\n');
}
