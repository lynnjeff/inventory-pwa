import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareItems, groupItems } from '../src/lib/itemOrder.ts'
import type { Item, Section } from '../src/lib/types.ts'

const mk = (id: string, name: string, sort_order: number | undefined, section_id: string | null, quantity = 1, target_quantity = 5): Item => ({
  id, org_id: 'org', barcode: null, part_number: null, brand: null, name, quantity, target_quantity,
  location: null, notes: null, updated_at: '2026-11-29T00:00:00Z', section_id, sort_order,
})
const sec = (id: string, name: string, sort_order: number): Section => ({ id, org_id: 'org', name, sort_order })

const sections = [sec('s2', 'Bins', 1), sec('s1', 'Shelf A', 0)]
const items = [
  mk('a', 'Zeta', 0, null, 0, 10),
  mk('b', 'Alpha', 1, null, 50, 10),
  mk('c', 'Washer', 0, 's1', 2, 5),
  mk('d', 'Anchor', 1, 's1', 9, 5),
  mk('e', 'Nut', 0, 's2', 1, 4),
]
const view = (its: Item[], secs: Section[] = sections) =>
  groupItems(its, secs).map((g) => `${g.section?.name ?? '-'}:${g.items.map((i) => i.id).join('')}`).join(' | ')

test('groups: not-in-a-section first, then sections in admin order, items by saved position', () => {
  assert.equal(view(items), '-:ab | Shelf A:cd | Bins:e')
})

test('changing counts (including crossing target / needs ordering) never moves a row', () => {
  const before = view(items)
  const bumped = items.map((i) => ({ ...i, quantity: i.quantity === 0 ? 99 : 0, target_quantity: i.target_quantity + 3, updated_at: new Date().toISOString() }))
  assert.equal(view(bumped), before)
})

test('order does not depend on the array order Dexie / sync hands us', () => {
  const before = view(items)
  assert.equal(view([...items].reverse()), before)
  assert.equal(view([items[3], items[0], items[4], items[2], items[1]], [...sections].reverse()), before)
})

test('saved position wins over name; name then id only break exact ties', () => {
  assert.ok(compareItems(mk('x', 'Zzz', 0, null), mk('y', 'Aaa', 1, null)) < 0)
  assert.ok(compareItems(mk('x', 'Bolt 2', 3, null), mk('y', 'Bolt 10', 3, null)) < 0)
  assert.ok(compareItems(mk('x', 'Same', 3, null), mk('y', 'Same', 3, null)) < 0)
})

test('items cached before positions existed sort after positioned ones', () => {
  assert.equal(view([mk('old', 'Aaa', undefined, null), mk('new', 'Zzz', 0, null)], []), '-:newold')
})

test('item pointing at an unknown (stale) section shows as not in a section', () => {
  assert.equal(view([mk('z', 'Ghost', 0, 'gone')], sections), '-:z | Shelf A: | Bins:')
})

test('does not mutate inputs', () => {
  const copy = JSON.stringify([items, sections])
  groupItems(items, sections)
  assert.equal(JSON.stringify([items, sections]), copy)
})
