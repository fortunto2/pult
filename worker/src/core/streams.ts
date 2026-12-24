// One living message per stream: a job-owned note's id carries its date (`sweep-2026-01-05`, `incident:disk:2026-01-05`),
// and a new note of the same stream closes every earlier open one. A decision card is never touched here.
import { applyExpire, getItem } from './store.ts';

const DATED = /^(.+?)[-:]\d{4}-\d{2}-\d{2}(?:-\d+)?(?:\.\d+)?$/;
/** A long note is several items: `key`, `key.2`, `key.3`. They are one note: same age, closed together. */
const noteOf = (id: string) => id.replace(/\.\d+$/, '');

/** The stream an id belongs to, or null for ids that are not date-keyed notes (a card, a one-off note). */
export function streamOf(id: string): string | null {
  return DATED.exec(id)?.[1] ?? null;
}

/** Expire every OLDER open note or incident of `id`'s stream. Returns the ids closed (the caller reconciles: an expired item's message is removed). */
export async function supersede(db: D1Database, userId: number, id: string, now: number): Promise<string[]> {
  const stream = streamOf(id);
  if (!stream) return [];
  const { results } = await db.prepare("SELECT id FROM items WHERE user_id = ? AND id != ? AND state IN ('new','shown') AND kind IN ('inbox','digest','incident') AND id LIKE ? ESCAPE '\\'")
    .bind(userId, id, `${stream.replace(/[%_\\]/g, '\\$&')}%`).all<{ id: string }>();
  const closed: string[] = [];
  for (const r of results) {
    if (streamOf(r.id) !== stream || noteOf(r.id) >= noteOf(id)) continue;   // only older ones: a late re-run of an old day must not close today's
    const item = await getItem(db, userId, r.id);
    if (item && await applyExpire(db, item, now, `stream:${id}`)) closed.push(r.id);
  }
  return closed;
}

/** The note `id` has `parts` parts now: the ones an earlier, longer version left behind are closed. Their hash goes too, so the same text coming back later is shown again. */
export async function dropParts(db: D1Database, userId: number, id: string, parts: number, now: number): Promise<number> {
  const { results } = await db.prepare("SELECT id FROM items WHERE user_id = ? AND state IN ('new','shown') AND kind IN ('inbox','digest') AND id LIKE ? ESCAPE '\\'").bind(userId, `${id.replace(/[%_\\]/g, '\\$&')}.%`).all<{ id: string }>();
  let n = 0;
  for (const r of results) {
    const part = /^\.(\d+)$/.exec(r.id.slice(id.length))?.[1], item = part && Number(part) > parts ? await getItem(db, userId, r.id) : null;
    if (!item || !(await applyExpire(db, item, now, 'job', `the note has ${parts} part(s) now`))) continue;
    await db.prepare("UPDATE items SET hash = '' WHERE user_id = ? AND id = ? AND state = 'expired'").bind(userId, r.id).run();
    n++;
  }
  return n;
}

/** The safety net behind `supersede` (hourly, and the item CLI's reap): per stream the newest open note stays, every older open one is closed. Returns the ids closed. */
export async function sweepStreams(db: D1Database, userId: number, now: number): Promise<string[]> {
  const { results } = await db.prepare("SELECT id FROM items WHERE user_id = ? AND state IN ('new','shown') AND kind IN ('inbox','digest','incident')").bind(userId).all<{ id: string }>();
  const newest = new Map<string, string>();
  for (const r of results) { const st = streamOf(r.id); if (st && (newest.get(st) ?? '') < r.id) newest.set(st, r.id); }
  const closed: string[] = [];
  for (const id of newest.values()) closed.push(...await supersede(db, userId, id, now));
  return closed;
}
