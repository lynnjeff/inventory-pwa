import type { Item, Section } from './types'

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const pos = (n: number | undefined) => (typeof n === 'number' ? n : Number.MAX_SAFE_INTEGER)
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * Order within a group: the admin-chosen position only. Quantity, target, needs-ordering and
 * updated_at are deliberately not used, so a count change or a sync never moves a row.
 * Name and id only break exact ties (e.g. two items created at the same moment).
 */
export function compareItems(a: Item, b: Item): number {
  return pos(a.sort_order) - pos(b.sort_order) || collator.compare(a.name ?? '', b.name ?? '') || byId(a, b)
}

export function compareSections(a: Section, b: Section): number {
  return a.sort_order - b.sort_order || collator.compare(a.name, b.name) || byId(a, b)
}

export interface ItemGroup { section: Section | null; items: Item[] }

/**
 * Groups for display: "not in a section" first, then sections in admin order.
 * An item pointing at a section this device doesn't know (stale cache) shows as not in a section.
 * Empty groups are included; the caller decides whether to show them.
 */
export function groupItems(items: readonly Item[], sections: readonly Section[]): ItemGroup[] {
  const sorted = [...sections].sort(compareSections)
  const known = new Set(sorted.map((s) => s.id))
  const by = new Map<string | null, Item[]>([[null, []], ...sorted.map((s) => [s.id, []] as [string, Item[]])])
  for (const i of items) by.get(i.section_id && known.has(i.section_id) ? i.section_id : null)!.push(i)
  return [{ section: null, items: by.get(null)!.sort(compareItems) },
    ...sorted.map((s) => ({ section: s, items: by.get(s.id)!.sort(compareItems) }))]
}
