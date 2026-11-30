import { cache } from './db'
import { typedQuantityDelta } from './quantity'
import { supabase } from './supabase'
import { uuid } from './uuid'
import { sectionsToCache } from './sectionSync'
import type { Item, ItemFields, Mutation } from './types'

const BASE_COLS = 'id, org_id, part_number, brand, barcode, name, quantity, target_quantity, location, notes, updated_at'
const COLS = `${BASE_COLS}, section_id, sort_order`

/** Apply a mutation to the local cache immediately (optimistic). */
export async function applyLocal(m: Mutation) {
  switch (m.kind) {
    case 'insert':
      await cache.items.put(m.item)
      break
    case 'update':
      await cache.items.update(m.id, { ...m.patch, updated_at: new Date().toISOString() })
      break
    case 'adjust': {
      const it = await cache.items.get(m.id)
      if (it) await cache.items.update(m.id, { quantity: Math.max(0, it.quantity + m.delta) })
      break
    }
    case 'delete':
      await cache.items.delete(m.id)
      break
    case 'order_received':
      await cache.items.where('org_id').equals(m.org_id).modify((it) => {
        if (it.quantity >= it.target_quantity) return false
        it.quantity = it.target_quantity
      })
      break
  }
}

export async function enqueue(org_id: string, m: Mutation) {
  const { data } = await supabase.auth.getSession()
  const user_id = data.session?.user.id
  // Per-mutation idempotency key so a retried request cannot apply a quantity change twice.
  if (m.kind === 'adjust' && !m.key) m = { ...m, key: uuid() }
  await applyLocal(m)
  await cache.outbox.add({ org_id, user_id, createdAt: Date.now(), mutation: m })
  void flushOutbox()
}

/** Save an item edit. Quantity is a delta from the loaded value, via the same adjust queue as +/-. */
export async function saveItemEdit(
  orgId: string,
  id: string,
  fields: ItemFields,
  loadedQuantity: number,
  reason?: string | null,
  note?: string | null,
) {
  const { quantity, ...patch } = fields
  await enqueue(orgId, { kind: 'update', id, patch })
  const delta = typedQuantityDelta(loadedQuantity, quantity)
  if (delta !== 0) await enqueue(orgId, { kind: 'adjust', id, delta, reason: reason ?? null, note: note ?? null })
}

async function send(m: Mutation) {
  switch (m.kind) {
    case 'insert': {
      // Position/section are server-assigned (new items go to the end of "not in a section").
      const { updated_at: _u, section_id: _s, sort_order: _o, ...row } = m.item
      void _u; void _s; void _o
      const { error } = await supabase.from('items').upsert(row, { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
      return
    }
    case 'update': {
      // quantity/org_id are server-controlled (quantity only via adjust_quantity); never send them in an edit.
      const { quantity: _q, org_id: _o, ...patch } = m.patch as Record<string, unknown>
      void _q; void _o
      const { error } = await supabase.from('items').update(patch).eq('id', m.id)
      if (error) throw error
      return
    }
    case 'adjust': {
      const { error } = await supabase.rpc('adjust_quantity', {
        p_item_id: m.id, p_delta: m.delta, p_reason: m.reason ?? null, p_note: m.note ?? null,
        p_idempotency_key: m.key ?? null,
      })
      if (error) throw error
      return
    }
    case 'delete': {
      const { error } = await supabase.from('items').delete().eq('id', m.id)
      if (error) throw error
      return
    }
    case 'order_received': {
      const { error } = await supabase.rpc('mark_order_received', { p_org_id: m.org_id })
      if (error) throw error
      return
    }
  }
}

function isNetworkError(e: unknown) {
  const msg = String((e as { message?: string })?.message ?? e)
  return !navigator.onLine || /fetch|network|Failed to fetch|Load failed/i.test(msg)
}

let flushing: Promise<void> | null = null
const listeners = new Set<() => void>()
export function onSyncChange(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } }
const notify = () => listeners.forEach((f) => f())

/** Send queued mutations in order. Network errors stop the flush. Server rejections stay on this device. */
export function flushOutbox(): Promise<void> {
  if (flushing) return flushing
  flushing = (async () => {
    try {
      if (!navigator.onLine) return
      const { data } = await supabase.auth.getSession()
      if (!data.session) return
      const uid = data.session.user.id
      // Outbox is scoped per user: never send (or show) another account's queued changes.
      // Entries queued before scoping existed have no owner; they belong to this device's current user.
      const all = await cache.outbox.orderBy('seq').toArray()
      for (const e of all) if (!e.user_id && e.seq != null) { await cache.outbox.update(e.seq, { user_id: uid }); e.user_id = uid }
      const entries = all.filter((e) => e.user_id === uid)
      for (const e of entries) {
        if (e.error) continue
        // Queued adjusts from before idempotency keys existed: assign and persist a key so retries stay safe.
        if (e.mutation.kind === 'adjust' && !e.mutation.key && e.seq != null) {
          e.mutation = { ...e.mutation, key: uuid() }
          await cache.outbox.update(e.seq, { mutation: e.mutation })
        }
        try {
          await send(e.mutation)
          await cache.outbox.delete(e.seq!)
        } catch (err) {
          if (isNetworkError(err)) break
          console.error('Sync rejected', e, err)
          await cache.outbox.update(e.seq!, { error: String((err as Error)?.message ?? err) })
        }
      }
    } finally {
      flushing = null
      notify()
    }
  })()
  return flushing
}

export async function listSyncErrors() {
  const uid = await currentUserId()
  return (await cache.outbox.toArray()).filter((entry) => entry.error && (!entry.user_id || entry.user_id === uid))
}

async function currentUserId() {
  return (await supabase.auth.getSession()).data.session?.user.id
}

export function mutationItemId(m: Mutation): string | null {
  if (m.kind === 'insert') return m.item.id
  if (m.kind === 'update' || m.kind === 'adjust' || m.kind === 'delete') return m.id
  return null
}

export async function retryFailed(): Promise<void> {
  const failed = await listSyncErrors()
  await cache.transaction('rw', cache.outbox, async () => {
    for (const entry of failed) {
      if (entry.seq == null) continue
      await cache.outbox.where('seq').equals(entry.seq).modify((row) => { delete row.error })
    }
  })
  await flushOutbox()
}

/** Replace the cache for an org with server truth, then re-apply any still-pending local mutations. */
export async function pullOrg(org_id: string): Promise<void> {
  const fetchItems = async (cols: string) => {
    const { data, error } = await supabase.from('items').select(cols).eq('org_id', org_id).order('name')
    return { data: data as unknown[] | null, error }
  }
  let res = await fetchItems(COLS)
  let hasSectionCols = true
  // Database without the sections migration yet: fall back to the old columns (list keeps name order).
  if (res.error?.code === '42703') { res = await fetchItems(BASE_COLS); hasSectionCols = false }
  const { data, error } = res
  if (error) throw error
  const sec = hasSectionCols
    ? await supabase.from('item_sections').select('id, org_id, name, sort_order').eq('org_id', org_id)
    : { data: null, error: null }
  if (sec.error) console.warn('sections pull failed; keeping cached sections', sec.error)
  const sections = sectionsToCache(sec, hasSectionCols)   // null = keep cached sections (transient failure)
  const pending = await cache.outbox.where('org_id').equals(org_id).sortBy('seq')
  await cache.transaction('rw', cache.items, cache.sections, async () => {
    await cache.items.where('org_id').equals(org_id).delete()
    await cache.items.bulkPut((data ?? []) as unknown as Item[])
    if (sections) {
      await cache.sections.where('org_id').equals(org_id).delete()
      await cache.sections.bulkPut(sections)
    }
  })
  for (const p of pending) await applyLocal(p.mutation)
  notify()
}

export async function pendingCount(): Promise<number> {
  const uid = await currentUserId()
  return (await cache.outbox.toArray()).filter((e) => !e.user_id || e.user_id === uid).length
}

const ORG_KEY = 'inventory.currentOrg'

/** Remove every locally stored trace of the session: cached items, outbox, orgs, saved org. */
export async function wipeLocalData() {
  try { await cache.transaction('rw', cache.items, cache.outbox, cache.meta, cache.sections, async () => {
    await Promise.all([cache.items.clear(), cache.outbox.clear(), cache.meta.clear(), cache.sections.clear()])
  }) } catch (e) { console.warn('wipe failed', e) }
  localStorage.removeItem(ORG_KEY)
}

/** If a different user signs in on this device, drop the previous user's cache/outbox first. */
export async function adoptUser(userId: string) {
  const prev = await cache.meta.get('userId')
  if (prev && prev.value !== userId) await wipeLocalData()
  if (!prev || prev.value !== userId) await cache.meta.put({ key: 'userId', value: userId })
}

/** Sign out and clear Dexie/IndexedDB, the outbox and the saved org. Offers to stay if changes are unsynced. */
export async function signOutAndWipe() {
  await flushOutbox().catch(() => undefined)
  const left = await pendingCount()
  if (left > 0 && !window.confirm(`${left} change${left === 1 ? '' : 's'} not yet synced will be lost if you sign out. Sign out anyway?`)) return false
  await supabase.auth.signOut()
  await wipeLocalData()
  return true
}

export function startAutoSync(getOrg: () => string | null) {
  const run = async () => {
    await flushOutbox()
    const org = getOrg()
    if (org && navigator.onLine) await pullOrg(org).catch((e) => console.warn('pull failed', e))
  }
  window.addEventListener('online', run)
  const t = window.setInterval(run, 60_000)
  return () => { window.removeEventListener('online', run); window.clearInterval(t) }
}

/**
 * Owner/admin list arrangement. Online only and never queued: the server checks the role on every call
 * (members get 42501), and the result is pulled straight back so every device shows the same order.
 */
export type OrganizeAction =
  | { kind: 'create_section'; org_id: string; name: string }
  | { kind: 'rename_section'; id: string; name: string }
  | { kind: 'delete_section'; id: string }
  | { kind: 'move_section'; id: string; direction: -1 | 1 }
  | { kind: 'move_item'; id: string; direction: -1 | 1 }
  | { kind: 'set_item_section'; id: string; section_id: string | null }

export async function organize(org_id: string, a: OrganizeAction): Promise<void> {
  if (!navigator.onLine) throw new Error('Organizing the list needs a connection.')
  const call = (() => {
    switch (a.kind) {
      case 'create_section': return supabase.rpc('create_item_section', { p_org_id: a.org_id, p_name: a.name })
      case 'rename_section': return supabase.rpc('rename_item_section', { p_section_id: a.id, p_name: a.name })
      case 'delete_section': return supabase.rpc('delete_item_section', { p_section_id: a.id })
      case 'move_section': return supabase.rpc('move_item_section', { p_section_id: a.id, p_direction: a.direction })
      case 'move_item': return supabase.rpc('move_item', { p_item_id: a.id, p_direction: a.direction })
      case 'set_item_section': return supabase.rpc('set_item_section', { p_item_id: a.id, p_section_id: a.section_id })
    }
  })()
  const { error } = await call
  if (error) throw error
  await flushOutbox()
  await pullOrg(org_id)
}
