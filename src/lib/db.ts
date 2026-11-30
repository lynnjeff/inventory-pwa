import Dexie, { type Table } from 'dexie'
import type { Item, OutboxEntry, Section } from './types'

/** Local offline cache. Supabase is the source of truth. */
class CacheDB extends Dexie {
  items!: Table<Item, string>
  outbox!: Table<OutboxEntry, number>
  meta!: Table<{ key: string; value: string }, string>
  sections!: Table<Section, string>
  constructor() {
    super('inventoryCache')
    this.version(1).stores({
      items: 'id, org_id, [org_id+name], [org_id+barcode], updated_at',
      outbox: '++seq, org_id, createdAt',
      meta: 'key',
    })
    this.version(2).stores({
      items: 'id, org_id, [org_id+name], [org_id+barcode], updated_at',
      outbox: '++seq, org_id, user_id, createdAt',
      meta: 'key',
    })
    // v3: admin-arranged sections. Items keep their schema; section_id / sort_order are plain (unindexed) fields.
    this.version(3).stores({
      items: 'id, org_id, [org_id+name], [org_id+barcode], updated_at',
      outbox: '++seq, org_id, user_id, createdAt',
      meta: 'key',
      sections: 'id, org_id',
    })
  }
}

export const cache = new CacheDB()
