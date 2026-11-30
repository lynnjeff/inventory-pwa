import type { Section } from './types'

/** Errors meaning "this database has no item_sections table yet" (Postgres / PostgREST schema cache). */
const TABLE_MISSING = new Set(['42P01', 'PGRST205'])

/**
 * What a pull should do with this org's cached sections.
 * - Fetch succeeded: replace with server truth.
 * - Sections are not in this database (table missing, or items came back without section columns): replace with none.
 * - Any other failure (network blip, token refresh, 5xx): return null = keep the cached sections untouched,
 *   so the list does not collapse into "Not in a section" and an admin never organizes against a wrong layout.
 * Items still carry section_id, so fresh items + last-known sections is consistent; an unknown section_id
 * just shows under "Not in a section" until the next good pull.
 */
export function sectionsToCache(
  sec: { data: unknown[] | null; error: { code?: string } | null },
  itemsHaveSectionColumns: boolean,
): Section[] | null {
  if (!itemsHaveSectionColumns) return []
  if (!sec.error) return (sec.data ?? []) as Section[]
  if (sec.error.code && TABLE_MISSING.has(sec.error.code)) return []
  return null
}
