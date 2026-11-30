import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sectionsToCache } from '../src/lib/sectionSync.ts'

const rows = [{ id: 's1', org_id: 'o', name: 'Shelf', sort_order: 0 }]

test('successful fetch replaces cached sections', () => {
  assert.deepEqual(sectionsToCache({ data: rows, error: null }, true), rows)
  assert.deepEqual(sectionsToCache({ data: null, error: null }, true), [])
})

test('transient failure keeps cached sections (null = do not touch)', () => {
  for (const code of [undefined, '', 'PGRST301', '500', '08006', '42501'])
    assert.equal(sectionsToCache({ data: null, error: { code } }, true), null)
})

test('table missing replaces with empty', () => {
  assert.deepEqual(sectionsToCache({ data: null, error: { code: '42P01' } }, true), [])
  assert.deepEqual(sectionsToCache({ data: null, error: { code: 'PGRST205' } }, true), [])
})

test('items without section columns (pre-migration DB) means no sections', () => {
  assert.deepEqual(sectionsToCache({ data: null, error: { code: 'PGRST301' } }, false), [])
  assert.deepEqual(sectionsToCache({ data: rows, error: null }, false), [])
})
