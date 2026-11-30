import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Header } from '../components/Header'
import { QtyReasonSheet } from '../components/QtyReasonSheet'
import { btnGhost, input } from '../components/ui'
import type { QtyReasonId } from '../lib/quantity'
import { useApp } from '../lib/AppContext'
import { exportOrderList } from '../lib/exportXlsx'
import { groupItems } from '../lib/itemOrder'
import type { OrganizeAction } from '../lib/sync'
import type { Item, Section } from '../lib/types'

const needs = (i: Item) => i.target_quantity - i.quantity > 0

export default function Home() {
  const { items, sections, loading, org, online, canOrganize, organize, adjustQuantity, markOrderReceived, unsavedItemIds } = useApp()
  const [q, setQ] = useState('')
  const [onlyNeeds, setOnlyNeeds] = useState(false)
  const [pending, setPending] = useState<{ id: string; from: number; delta: number } | null>(null)
  // Organize mode: owner/admin only, entered with an explicit button. Arrangement never changes otherwise.
  const [organizing, setOrganizing] = useState(false)
  const [busy, setBusy] = useState(false)
  const nav = useNavigate()
  const arranging = organizing && canOrganize
  const locked = busy || !online
  const list = useMemo(() => {
    const s = arranging ? '' : q.trim().toLowerCase()
    return items
      .filter((i) => !s || [i.part_number, i.brand, i.name, i.barcode].some((v) => (v ?? '').toLowerCase().includes(s)))
      .filter((i) => arranging || !onlyNeeds || needs(i))
  }, [items, q, onlyNeeds, arranging])
  // Order comes only from the saved arrangement (section order, then position). Counts never move a row.
  const groups = useMemo(() => groupItems(list, sections), [list, sections])
  const sortedSections = groups.flatMap((g) => (g.section ? [g.section] : []))

  const run = async (a: OrganizeAction) => {
    if (busy) return
    setBusy(true)
    try { await organize(a) } catch (e) { alert(`Couldn't change the list: ${(e as Error)?.message ?? e}`) } finally { setBusy(false) }
  }
  const tooLong = (name: string) => {
    if (name.length <= 60) return false
    alert('Section names can be at most 60 characters.')
    return true
  }
  const newSection = () => {
    const name = window.prompt('New section name (for example a shelf, cabinet, or bin):')?.trim()
    if (name && org && !tooLong(name)) void run({ kind: 'create_section', org_id: org.id, name })
  }
  const renameSection = (sec: Section) => {
    const name = window.prompt('Rename section:', sec.name)?.trim()
    if (name && name !== sec.name && !tooLong(name)) void run({ kind: 'rename_section', id: sec.id, name })
  }
  const deleteSection = (sec: Section) => {
    if (window.confirm(`Delete section "${sec.name}"? Its items move to "Not in a section". No items are deleted.`)) void run({ kind: 'delete_section', id: sec.id })
  }

  const received = async () => {
    if (window.confirm('Mark order received? Items below target are filled up to their target. Items already at or above target stay as they are.')) await markOrderReceived()
  }

  return (
    <div className="min-h-screen">
      <Header title="Inventory" showScan />
      <main className="mx-auto max-w-2xl space-y-4 px-4 pt-4 pb-24">
        {arranging && (
          <div className="space-y-2 rounded-xl border border-sky-700 bg-sky-950/60 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <p className="mr-auto font-semibold text-sky-200">Organizing the list</p>
              <button className={`${btnGhost} text-sm`} disabled={locked} onClick={newSection}>New section</button>
              <button className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white" onClick={() => setOrganizing(false)}>Done</button>
            </div>
            <p className="text-sky-100/80">Use ↑ ↓ to move a line, or "Move to…" to put it in a section. + and − are paused while organizing; counts never change the order. Changes save for everyone in {org?.name ?? 'this organization'}.</p>
            {!online && <p className="text-amber-300">You're offline. Organizing needs a connection, so these controls are paused.</p>}
          </div>
        )}
        <div className={`flex flex-wrap items-center gap-2 ${arranging ? 'hidden' : ''}`}>
          <p className="mr-auto text-sm text-slate-400">Overview · {list.length} item{list.length === 1 ? '' : 's'}</p>
          {canOrganize && (
            <button className={`${btnGhost} text-sm`} disabled={!online} title={online ? 'Arrange sections and item order (owners and admins)' : 'Organizing needs a connection'} onClick={() => setOrganizing(true)}>Organize list</button>
          )}
          <button className={`${btnGhost} text-sm ${onlyNeeds ? 'border-amber-500 text-amber-300' : ''}`} onClick={() => setOnlyNeeds((v) => !v)}>Needs ordering</button>
          <button className={`${btnGhost} text-sm`} disabled={!items.length} onClick={() => { if (!exportOrderList(items, org?.name)) alert('Nothing needs ordering.') }}>Export Order List (XLSX)</button>
        </div>
        <input className={`${input} ${arranging ? 'hidden' : ''}`} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search part #, brand, or name" />
        {loading ? <p className="text-slate-400">Loading…</p> : !list.length && !arranging ? (
          <p className="text-slate-400">No items yet. Scan a barcode or <button className="underline" onClick={() => nav('/new')}>add one</button>.</p>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => {
              const showHeader = g.section !== null || (sections.length > 0 && (g.items.length > 0 || arranging))
              if (!g.items.length && !arranging) return null
              if (g.section === null && !g.items.length && !sections.length) return null
              const sec = g.section
              const si = sec ? sortedSections.indexOf(sec) : -1
              return (
                <section key={sec?.id ?? 'none'} aria-label={sec?.name ?? 'Not in a section'}>
                  {showHeader && (
                    <div className="mb-2 flex items-center gap-2">
                      <h2 className={`mr-auto text-sm font-semibold uppercase tracking-wide ${sec ? 'text-sky-300' : 'text-slate-500'}`}>{sec?.name ?? 'Not in a section'}</h2>
                      {arranging && sec && (
                        <div className="flex gap-1 text-xs">
                          <button className={`${btnGhost} px-2 py-1`} disabled={locked || si <= 0} aria-label={`Move section ${sec.name} up`} onClick={() => void run({ kind: 'move_section', id: sec.id, direction: -1 })}>↑</button>
                          <button className={`${btnGhost} px-2 py-1`} disabled={locked || si >= sortedSections.length - 1} aria-label={`Move section ${sec.name} down`} onClick={() => void run({ kind: 'move_section', id: sec.id, direction: 1 })}>↓</button>
                          <button className={`${btnGhost} px-2 py-1`} disabled={locked} onClick={() => renameSection(sec)}>Rename</button>
                          <button className={`${btnGhost} px-2 py-1 text-red-300`} disabled={locked} onClick={() => deleteSection(sec)}>Delete</button>
                        </div>
                      )}
                    </div>
                  )}
                  {arranging && !g.items.length && <p className="text-sm text-slate-500">Empty. Use "Move to…" on an item to put it here.</p>}
                  <ul className="space-y-2">
                    {g.items.map((i, ii) => {
                      const order = Math.max(i.target_quantity - i.quantity, 0)
                      const color = i.quantity === 0 ? 'text-red-400' : i.quantity < 5 ? 'text-amber-400' : 'text-emerald-400'
                      return (
                        <li key={i.id} onClick={arranging ? undefined : () => nav(`/item/${i.id}`)} className={`${arranging ? '' : 'cursor-pointer '}rounded-xl border border-slate-800 bg-slate-900/80 p-3`}>
                          <div className="flex items-start gap-3">
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-semibold">
                                {[i.part_number, i.brand].filter(Boolean).join(' · ') || i.name}
                                {unsavedItemIds.includes(i.id) && <span className="ml-2 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium text-amber-200">unsaved</span>}
                              </p>
                              <p className="truncate text-sm text-slate-300">{i.name}</p>
                              <p className="truncate text-xs text-slate-500">{i.barcode ? `Barcode ${i.barcode}` : 'No barcode'}{i.location ? ` · ${i.location}` : ''}</p>
                            </div>
                            {arranging ? (
                              <div className="flex flex-col items-end gap-1" onClick={(e) => e.stopPropagation()}>
                                <div className="flex gap-1">
                                  <button className="h-9 w-9 rounded-lg bg-slate-800 disabled:opacity-40" disabled={locked || ii === 0} aria-label="Move up" onClick={() => void run({ kind: 'move_item', id: i.id, direction: -1 })}>↑</button>
                                  <button className="h-9 w-9 rounded-lg bg-slate-800 disabled:opacity-40" disabled={locked || ii === g.items.length - 1} aria-label="Move down" onClick={() => void run({ kind: 'move_item', id: i.id, direction: 1 })}>↓</button>
                                </div>
                                <select aria-label="Move to section" className="rounded bg-slate-800 px-2 py-1 text-xs" disabled={locked} value=""
                                  onChange={(e) => { const v = e.target.value; if (v) void run({ kind: 'set_item_section', id: i.id, section_id: v === '__none' ? null : v }) }}>
                                  <option value="">Move to…</option>
                                  {i.section_id && <option value="__none">Not in a section</option>}
                                  {sortedSections.filter((x) => x.id !== i.section_id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                                </select>
                              </div>
                            ) : (
                              <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                <button className="h-9 w-9 rounded-lg bg-slate-800 text-lg disabled:opacity-40" disabled={i.quantity <= 0} onClick={() => setPending({ id: i.id, from: i.quantity, delta: -1 })}>-</button>
                                <button className="h-9 w-9 rounded-lg bg-slate-800 text-lg" onClick={() => setPending({ id: i.id, from: i.quantity, delta: 1 })}>+</button>
                              </div>
                            )}
                          </div>
                          <div className="mt-2 grid grid-cols-3 text-center text-xs text-slate-400">
                            <div>On hand<p className={`text-base font-semibold ${color}`}>{i.quantity}</p></div>
                            <div>Target<p className="text-base font-semibold text-slate-200">{i.target_quantity}</p></div>
                            <div>Order<p className={`text-base font-semibold ${order ? 'text-amber-300' : 'text-slate-500'}`}>{order}</p></div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </div>
        )}
        {pending && (
          <QtyReasonSheet
            from={pending.from}
            to={Math.max(0, pending.from + pending.delta)}
            onCancel={() => setPending(null)}
            onSave={(reason: QtyReasonId, note) => { void adjustQuantity(pending.id, pending.delta, reason, note || null); setPending(null) }}
          />
        )}
        <div className="flex flex-wrap gap-2 pt-2">
          <button className={btnGhost} disabled={!items.length} onClick={() => void received()}>Mark order received (reset to target)</button>
          <button className={btnGhost} onClick={() => nav('/import')}>CSV Import</button>
          <button className={btnGhost} onClick={() => nav('/new')}>New item</button>
        </div>
      </main>
    </div>
  )
}
