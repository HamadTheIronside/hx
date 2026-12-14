// Wire types of the specs plugin: a machine's hardware inventory as rows of values per section.
export const SPECS_SECTIONS = ['system', 'cpu', 'memory', 'gpu', 'storage', 'network', 'pci', 'usb', 'sensors', 'displays', 'battery'] as const;
export type SpecsSectionName = typeof SPECS_SECTIONS[number];
export type SpecValue = string | number | boolean | string[];
export type SpecRow = { id: string; kind: string; values: Record<string, SpecValue> };
export type SpecSection = { complete: boolean; rows: SpecRow[]; notes: string[] };
export type Specs = { node: string; collectedAt: number; sections: Partial<Record<SpecsSectionName, SpecSection>> };

export const revealSpecsDescription = 'Show serial numbers and MAC addresses (redacted by default)';
export const sectionSpecsDescription = 'Only this section of the inventory';

// Only the explicitly sourced identifier fields are sensitive; do not persist or compare their values.
export function redactSpecs(specs: Specs): Specs {
  return { ...specs, sections: Object.fromEntries(Object.entries(specs.sections).map(([name, section]) => [name, {
    ...section, rows: section.rows.map(({ values, ...row }) => {
      const safe = { ...values };
      for (const key of ['serial', 'mac']) if (Object.hasOwn(safe, key)) safe[key] = '[redacted]';
      return { ...row, values: safe };
    }),
  }])) };
}
