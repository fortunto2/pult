// D1 around fsm.ts. Every transition is one conditional UPDATE (compare-and-set on the old state) plus its log row in one batch:
// zero rows matched means somebody else got there first, and nothing is logged.
import { WORK_HOURS, type Incoming, type Item, type LogRow, type State } from './contract.ts';
import { cardRev } from './grammar.ts';
import { partOf } from './roll.ts';
import { sweepItem, transition, unwork, upsert, work, type UpsertResult } from './fsm.ts';

type Row = Record<string, unknown>;
const J = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

export function rowToItem(r: Row): Item {
  return { ...(r as unknown as Item), actions: JSON.parse(String(r.actions ?? '[]')), payload: r.payload ? JSON.parse(String(r.payload)) : null, loud: !!r.loud,
    working: (r.working as string | null) ?? null, custom: r.custom ? JSON.parse(String(r.custom)) : [] };
}

const logStmt = (db: D1Database, l: LogRow, updateKey?: string) =>
  db.prepare('INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note, update_key) SELECT ?,?,?,?,?,?,?,? WHERE changes() > 0')
    .bind(l.user_id, l.item_id, l.at, l.from_state, l.to_state, l.by, l.note, updateKey ?? null);
// The Telegram update of a tap is stored with the change it made, in the same batch: delivered again, it changes nothing, also when the card is open again by then.
const ONCE = ' AND NOT EXISTS (SELECT 1 FROM item_log WHERE update_key = ?)';
export const tapDone = async (db: D1Database, updateKey: string): Promise<boolean> => !!(await db.prepare('SELECT 1 AS x FROM item_log WHERE update_key = ?').bind(updateKey).first());
/** The SET of a write that touches only these keys of the payload (bind each value as JSON): what somebody else wrote next to them since the read stays, an answered question about a mail above all. */
export const setKeys = (keys: string[]) => `payload = json_set(COALESCE(payload, '{}')${keys.map(k => `, '$.${k}', json(?)`).join('')})`;

export async function getItem(db: D1Database, userId: number, id: string): Promise<Item | null> {
  const r = await db.prepare('SELECT * FROM items WHERE user_id = ? AND id = ?').bind(userId, id).first<Row>();
  return r ? rowToItem(r) : null;
}
export async function getByShort(db: D1Database, userId: number, short: string): Promise<Item | null> {
  const r = await db.prepare('SELECT * FROM items WHERE user_id = ? AND short = ?').bind(userId, short).first<Row>();
  return r ? rowToItem(r) : null;
}
export async function listItems(db: D1Database, userId: number, f: { state?: string; kind?: string }): Promise<Item[]> {
  const where = ['user_id = ?'], args: unknown[] = [userId];
  if (f.state === 'open') where.push("state IN ('new','shown','snoozed')");
  else if (f.state) { where.push('state = ?'); args.push(f.state); }
  if (f.kind) { where.push('kind = ?'); args.push(f.kind); }
  const { results } = await db.prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY first_seen DESC LIMIT 200`).bind(...args).all<Row>();
  return results.map(rowToItem);
}

// Content only for an in-place update; a reopen also restarts the life of the item. Never the message fields: the renderer owns those.
// `changes() > 0`: only when the conditional update and its log row right before it in the batch went through.
const writeAll = (db: D1Database, i: Item, reopen: boolean) =>
  db.prepare(`UPDATE items SET kind=?, urgency=?, last_seen=?, source=?, title=?, body=?, actions=?, payload=?, origin_user=?, loud=?, custom=?
    ${reopen ? ", gen=gen+1, state='new', first_seen=?, shown_at=NULL, snooze_until=NULL, closed_at=NULL, working=NULL, expires_at=?, loud_sent_at=NULL, folded_at=NULL, msg_state=CASE WHEN msg_state='gone' THEN 'none' ELSE msg_state END, tg_message_id=CASE WHEN msg_state='gone' THEN NULL ELSE tg_message_id END" : ''}
    WHERE user_id=? AND id=? AND hash=? AND changes() > 0`)
    .bind(i.kind, i.urgency, i.last_seen, i.source, i.title, i.body, JSON.stringify(i.actions), J(i.payload), i.origin_user, i.loud ? 1 : 0, JSON.stringify(i.custom),
      ...(reopen ? [i.first_seen, i.expires_at] : []), i.user_id, i.id, i.hash);

export class OtherNote extends Error {}
/** Insert / touch / update / reopen. Returns what happened so the caller knows whether to render. A write holds only for the card as it was read (state, content, payload): when the owner answered it
 *  or a draft arrived in between, it is read again, so an answer to the old question never lands on the new one. Throws when the card changes on every try. An OtherNote when a part of a long note would overwrite an item that is not that note's. */
export async function upsertItem(db: D1Database, userId: number, inc: Incoming, now: number, by = 'job'): Promise<UpsertResult> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await db.prepare('SELECT * FROM items WHERE user_id = ? AND id = ?').bind(userId, inc.id).first<Row>(), existing = row && rowToItem(row);
    const asRead = [userId, inc.id, row?.hash ?? null, row?.state ?? null, row?.payload ?? null];
    const part = partOf(inc);
    if (part && existing && partOf(existing) !== part) throw new OtherNote(inc.id);
    const r = upsert(existing, inc, userId, now, by);
    const i = r.item;
    if (r.kind === 'insert') {
      const ins = db.prepare(`INSERT OR IGNORE INTO items (user_id, id, short, origin_user, kind, urgency, state, first_seen, last_seen, expires_at, source,
        title, body, actions, payload, hash, loud, custom, held) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(userId, i.id, i.short, i.origin_user, i.kind, i.urgency, 'new', now, now, i.expires_at, i.source, i.title, i.body, JSON.stringify(i.actions), J(i.payload), i.hash, i.loud ? 1 : 0, JSON.stringify(i.custom), inc.held ? 1 : 0);
      const res = await db.batch([ins, logStmt(db, r.log!)]);
      if (res[0].meta.changes) return r;
      continue;  // lost a race with a concurrent insert of the same id: redo as touch/update
    }
    if (r.kind === 'touch') {
      // the card's contract fields are not in the hash: a changed `meta` is written here and the message re-rendered (edit), nothing reopens
      const metaNow = JSON.stringify(((existing?.payload ?? {}) as { meta?: unknown }).meta ?? null), metaNew = JSON.stringify(((inc.payload ?? {}) as { meta?: unknown }).meta ?? null);
      if (existing && (existing.state === 'new' || existing.state === 'shown') && metaNew !== 'null' && metaNow !== metaNew) {
        const merged = { ...((existing.payload ?? {}) as object), meta: (inc.payload as { meta: unknown }).meta };
        const w = await db.prepare('UPDATE items SET last_seen = ?, payload = ?, rendered_hash = NULL WHERE user_id = ? AND id = ? AND hash = ? AND state = ? AND payload IS ?').bind(now, JSON.stringify(merged), ...asRead).run();
        if (!w.meta.changes) continue;
        return { ...r, kind: 'update' };
      }
      await db.prepare('UPDATE items SET last_seen = ? WHERE user_id = ? AND id = ?').bind(now, userId, i.id).run(); return r;
    }
    // update / reopen: CAS on the card as it was read, so two writers do not both log
    const cas = db.prepare('UPDATE items SET hash = ? WHERE user_id = ? AND id = ? AND hash = ? AND state = ? AND payload IS ?').bind(i.hash, ...asRead);
    const res = await db.batch([cas, logStmt(db, r.log!), writeAll(db, i, r.kind === 'reopen')]);
    if (res[0].meta.changes) return r;
  }
  throw new Error(`item ${inc.id} keeps changing, not written`);
}

/** The job a write to a card speaks for. `told`: it carries that job's verdict (`events.settle`). */
interface JobWord { id: number; told: boolean }
// The last job of a card decides about it: this write holds only while no other one waits or runs and, for a verdict, while it is still on the event and no job of the card was stopped or given up after it; the same batch takes it off when the write went through, so it counts once.
const LAST_JOB = " AND NOT EXISTS (SELECT 1 FROM events e WHERE e.user_id = items.user_id AND e.item_id = items.id AND e.id != ? AND e.status IN ('queued','running'))";
const ifLast = (job?: JobWord) => job ? LAST_JOB + (job.told ? ` AND EXISTS (SELECT 1 FROM events v WHERE v.id = ? AND v.settle IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM events w WHERE w.user_id = v.user_id AND w.item_id = v.item_id AND w.status IN ('stopped','failed','expired') AND (w.acked_at, w.id) > (v.acked_at, v.id)))` : '') : '';
const jobArgs = (job?: JobWord) => job ? (job.told ? [job.id, job.id] : [job.id]) : [];
const settled = (db: D1Database, job?: JobWord) => job ? [db.prepare('UPDATE events SET settle = NULL WHERE id = ? AND changes() > 0').bind(job.id)] : [];   // after logStmt: only when the card changed

/** A state action from a button or a job. Null when nothing changed (double press, closed, not allowed). */
export async function applyAction(db: D1Database, item: Item, action: string, now: number, by: string, tz?: string, updateKey?: string, job?: JobWord): Promise<Item | null> {
  const t = transition(item, action, now, by, tz);
  if (!t) return null;
  const res = await db.batch([
    db.prepare(`UPDATE items SET state = ?, snooze_until = ?, closed_at = ?, working = NULL WHERE user_id = ? AND id = ? AND state = ? AND gen = ? AND hash = ? AND working IS ?${updateKey ? ONCE : ''}${ifLast(job)}`)
      .bind(t.item.state, t.item.snooze_until, t.item.closed_at, item.user_id, item.id, item.state, item.gen ?? 0, item.hash, item.working, ...(updateKey ? [updateKey] : []), ...jobArgs(job)),
    logStmt(db, t.log, updateKey), ...settled(db, job),
  ]);
  return res[0].meta.changes ? t.item : null;
}

/** Hourly: expire undecided, wake snoozed. Returns the users whose messages now need a render. */
export async function sweep(db: D1Database, now: number, todayCap = 5): Promise<number[]> {
  const { results } = await db.prepare(
    `SELECT * FROM items WHERE (state IN ('new','shown') AND expires_at IS NOT NULL AND expires_at <= ?1)
        OR (state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?1) LIMIT 500`).bind(now).all<Row>();
  const users = new Set<number>();
  const onToday = new Map<number, number>();   // visible decision cards on today/now per user: a card that wakes into a full day goes to `week`, so the cap holds between the runner's reaps too
  const todayCount = async (uid: number) => onToday.get(uid) ?? (await db.prepare("SELECT count(*) n FROM items WHERE user_id = ? AND kind = 'decision' AND state IN ('new','shown') AND urgency IN ('today','now')").bind(uid).first<{ n: number }>())?.n ?? 0;
  for (const row of results) {
    const item = rowToItem(row), s = sweepItem(item, now);
    if (!s) continue;
    if (item.state === 'snoozed' && s.item.state === 'new' && item.kind === 'decision' && item.urgency === 'today') {
      const n = await todayCount(item.user_id);
      if (n >= todayCap) s.item = { ...s.item, urgency: 'week' }; else onToday.set(item.user_id, n + 1);
    }
    const res = await db.batch([
      db.prepare('UPDATE items SET state = ?, snooze_until = ?, closed_at = ?, shown_at = ?, rendered_hash = ?, expires_at = ?, urgency = ?, working = NULL WHERE user_id = ? AND id = ? AND state = ?')
        .bind(s.item.state, s.item.snooze_until, s.item.closed_at, s.item.shown_at, s.item.rendered_hash, s.item.expires_at, s.item.urgency, item.user_id, item.id, item.state),
      logStmt(db, s.log),
    ]);
    if (res[0].meta.changes) users.add(item.user_id);
  }
  return [...users];
}

/** Items the renderer may need to touch: open ones, and closed ones whose message still exists. */
export async function renderable(db: D1Database, userId: number): Promise<Item[]> {
  const { results } = await db.prepare(
    `SELECT * FROM items WHERE user_id = ?
       AND (state IN ('new','shown','snoozed') OR msg_state IN ('live','collapsed','sending')) AND (msg_state != 'gone' OR state IN ('new','shown')) AND held = 0 LIMIT 300`).bind(userId).all<Row>();
  return results.map(rowToItem);
}

// --- message bookkeeping, driven by the result of each Telegram op ---
export async function claimSend(db: D1Database, i: Item, now: number): Promise<boolean> {
  const r = await db.prepare("UPDATE items SET msg_before = msg_state, msg_claimed_at = ?, msg_state = 'sending' WHERE user_id = ? AND id = ? AND msg_state = ? AND state IN ('new','shown')")
    .bind(now, i.user_id, i.id, i.msg_state).run();
  return r.meta.changes > 0;
}
/** Longer than the longest batch of messages with its gaps: a claim older than this belongs to a worker that is gone. */
export const MSG_CLAIM_MS = 10 * 60e3;
const deadClaim = (i: Item, now: number) => i.msg_state === 'sending' && now - (i.msg_claimed_at ?? 0) > MSG_CLAIM_MS;
/** The worker stopped between the claim and the record of the message: the card goes back to what it showed before and is rendered again. At worst the owner sees it twice; without this he never sees it. True when there was one. */
export async function dropDeadClaims(db: D1Database, items: Item[], now: number): Promise<boolean> {
  const dead = items.filter(i => deadClaim(i, now));
  for (const i of dead) await db.prepare("UPDATE items SET msg_state = COALESCE(msg_before, CASE WHEN tg_message_id IS NULL THEN 'none' ELSE 'live' END), rendered_hash = NULL WHERE user_id = ? AND id = ? AND msg_state = 'sending' AND msg_claimed_at IS ?")
    .bind(i.user_id, i.id, i.msg_claimed_at ?? null).run();
  return dead.length > 0;
}
export async function releaseClaim(db: D1Database, i: Item): Promise<void> {
  await db.prepare("UPDATE items SET msg_state = ? WHERE user_id = ? AND id = ? AND msg_state = 'sending'")
    .bind(i.msg_state === 'live' ? 'live' : i.tg_message_id ? 'collapsed' : 'none', i.user_id, i.id).run();
}
export async function markSent(db: D1Database, i: Item, messageId: number, hash: string, now: number, rang: boolean, bumped = false): Promise<void> {
  await db.batch([
    db.prepare("UPDATE items SET state = 'shown' WHERE user_id = ? AND id = ? AND state = 'new'").bind(i.user_id, i.id),
    logStmt(db, { user_id: i.user_id, item_id: i.id, at: now, from_state: 'new' as State, to_state: 'shown', by: 'bot', note: `message ${messageId}` }),
    db.prepare(`UPDATE items SET msg_state = 'live', tg_message_id = ?, shown_at = ?, rendered_hash = ?${rang ? ', loud_sent_at = ?' : ''}${bumped ? ', bumped_at = ?' : ''}
      WHERE user_id = ? AND id = ?`).bind(messageId, now, hash, ...(rang ? [now] : []), ...(bumped ? [now] : []), i.user_id, i.id),
    db.prepare('INSERT OR REPLACE INTO item_msgs (user_id, tg_message_id, item_id) VALUES (?,?,?)').bind(i.user_id, messageId, i.id),
  ]);
}

/** When a decision or inbox message last rang: the next loud one within the quiet window is sent silent (one ring per batch). */
export async function lastRang(db: D1Database, userId: number): Promise<number> {
  const r = await db.prepare("SELECT MAX(loud_sent_at) AS t FROM items WHERE user_id = ? AND kind IN ('decision','inbox')").bind(userId).first<{ t: number | null }>();
  return r?.t ?? 0;
}
export async function markEdited(db: D1Database, i: Item, hash: string): Promise<void> {
  await db.prepare('UPDATE items SET rendered_hash = ? WHERE user_id = ? AND id = ?').bind(hash, i.user_id, i.id).run();
}
export async function markCollapsed(db: D1Database, i: Item): Promise<void> {
  await db.prepare("UPDATE items SET msg_state = 'collapsed' WHERE user_id = ? AND id = ?").bind(i.user_id, i.id).run();
}
export async function markGone(db: D1Database, i: Item): Promise<void> {
  await db.prepare("UPDATE items SET msg_state = 'gone' WHERE user_id = ? AND id = ?").bind(i.user_id, i.id).run();
}

/** The card a message shows or once showed. Null means the message was never a card, so a reply to it may be a chat turn. */
export async function getByMessage(db: D1Database, userId: number, messageId: number): Promise<Item | null> {
  const r = await db.prepare("SELECT * FROM items WHERE user_id = ? AND tg_message_id = ? AND msg_state IN ('live','collapsed')").bind(userId, messageId).first<Row>()
    ?? await db.prepare('SELECT i.* FROM item_msgs m JOIN items i ON i.user_id = m.user_id AND i.id = m.item_id WHERE m.user_id = ? AND m.tg_message_id = ?').bind(userId, messageId).first<Row>();
  return r ? rowToItem(r) : null;
}

/** A reply or custom button on an item: log it; a decision (open or snoozed) moves to "working". Returns true when the state moved. */
export async function applyWork(db: D1Database, item: Item, text: string, now: number, by: string, note: string, dedupe = false, updateKey?: string): Promise<boolean> {
  const w = item.kind === 'decision' ? work(item, text, now, by, note, dedupe) : null;
  if (!w) {
    // other kinds, closed items and repeated presses: a reply is still history, a repeated press is not
    if (!dedupe) await db.prepare('INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note) VALUES (?,?,?,?,?,?,?)')
      .bind(item.user_id, item.id, now, item.state, item.state, by, `${note}: ${text.slice(0, 80)}`).run();
    return false;
  }
  if (updateKey) w.log.note += ` [${updateKey}]`;   // which press marked the card, see markedBy
  const res = await db.batch([
    db.prepare("UPDATE items SET state = 'snoozed', snooze_until = ?, working = ?, closed_at = NULL WHERE user_id = ? AND id = ? AND state = ? AND IFNULL(working, '') != ?")
      .bind(w.item.snooze_until, text, item.user_id, item.id, item.state, dedupe ? text : '\u0000'),
    logStmt(db, w.log),
  ]);
  return res[0].meta.changes > 0;
}

/** The card is «working» because of this very press (`note` and `updateKey` as given to applyWork). Telegram delivers a press again when it failed after the mark and before its job was stored: that is not a second tap. */
export async function markedBy(db: D1Database, item: Item, note: string, updateKey: string): Promise<boolean> {
  const r = await db.prepare(`SELECT l.note FROM item_log l JOIN items i ON i.user_id = l.user_id AND i.id = l.item_id
    WHERE l.user_id = ? AND l.item_id = ? AND i.state = 'snoozed' AND i.working IS NOT NULL AND substr(l.note, 1, ?) = ? ORDER BY l.n DESC LIMIT 1`)
    .bind(item.user_id, item.id, note.length + 2, `${note}: `).first<{ note: string }>();
  return !!r?.note.endsWith(` [${updateKey}]`);
}

/** The card was marked «working» with this `updateKey` at some time, whatever happened to it since. */
export const markedOnce = async (db: D1Database, item: Item, updateKey: string): Promise<boolean> =>
  !!(await db.prepare('SELECT 1 AS x FROM item_log WHERE user_id = ? AND item_id = ? AND substr(note, ?) = ? LIMIT 1').bind(item.user_id, item.id, -(updateKey.length + 3), ` [${updateKey}]`).first());

export async function applyUnwork(db: D1Database, item: Item, now: number, by: string, job?: JobWord): Promise<boolean> {
  const u = unwork(item, now, by);
  if (!u) return false;
  const res = await db.batch([
    db.prepare(`UPDATE items SET state = 'new', snooze_until = NULL, working = NULL, shown_at = NULL, rendered_hash = NULL WHERE user_id = ? AND id = ? AND state = 'snoozed' AND working = ?${ifLast(job)}`).bind(item.user_id, item.id, item.working, ...jobArgs(job)),
    logStmt(db, u.log), ...settled(db, job),
  ]);
  return res[0].meta.changes > 0;
}

/** Tells the card what its finished job said (`events.settle`, written with the end of the job), once. `done` closes the card, `reopen` puts it back on the list; while another job of the card waits or runs nothing changes, the last one decides.
 *  A `done` speaks about the content the job was queued for: when a feed has replaced it since, or nobody knows which content that was, the card goes back on the list instead. True when the card changed. */
export async function settleJob(db: D1Database, eventId: number, now: number, tz: string): Promise<boolean> {
  const job = { id: eventId, told: true };
  for (let i = 0; i < 2; i++) {   // again when a feed wrote the card between the read and the write
    const ev = await db.prepare('SELECT user_id, item_id, item_rev, settle FROM events WHERE id = ? AND settle IS NOT NULL').bind(eventId).first<{ user_id: number; item_id: string; item_rev: string | null; settle: string }>();
    if (!ev) return false;
    const item = await getItem(db, ev.user_id, ev.item_id);
    if (item && (ev.settle === 'done' && ev.item_rev === cardRev(item) ? await applyAction(db, { ...item, actions: [...item.actions, 'done'] }, 'done', now, 'job', tz, undefined, job) : await applyUnwork(db, item, now, 'job', job))) return true;
  }
  await db.prepare('UPDATE events SET settle = NULL WHERE id = ?').bind(eventId).run();   // nothing to tell: the card is closed, put off by him, or another job of it goes on
  return false;
}

/** The safety net, hourly: verdicts whose worker stopped before the card heard them, and cards still «working» on a job that ended without one (stopped in the queue, expired, given up after its tries).
 *  Such a job was queued with the card's present mark (its time is `snooze_until` minus the working hours) or after it. */
export async function releaseCards(db: D1Database, userId: number, now: number, tz: string): Promise<number> {
  let n = 0;
  const { results: told } = await db.prepare('SELECT id FROM events WHERE user_id = ? AND settle IS NOT NULL ORDER BY id').bind(userId).all<{ id: number }>();
  for (const e of told) if (await settleJob(db, e.id, now, tz)) n++;
  const { results } = await db.prepare(`SELECT i.*, (SELECT MAX(e.id) FROM events e WHERE e.user_id = i.user_id AND e.item_id = i.id AND e.created_at >= i.snooze_until - ${WORK_HOURS * 3600e3} AND e.status IN ('stopped','failed','expired')) AS ended
    FROM items i WHERE user_id = ? AND state = 'snoozed' AND working IS NOT NULL AND ended IS NOT NULL`).bind(userId).all<Row>();
  for (const r of results) if (await applyUnwork(db, rowToItem(r), now, 'job', { id: Number(r.ended), told: false })) n++;
  return n;
}

/** The expanded section of a card (the "More" button): kept in the payload, outside the content hash, so it never reopens or re-sends the card. */
export async function setDetail(db: D1Database, item: Item, text: string, now: number, by: string): Promise<boolean> {
  const res = await db.batch([
    db.prepare(`UPDATE items SET ${setKeys(['detail'])} WHERE user_id = ? AND id = ? AND hash = ? AND gen = ?`).bind(JSON.stringify(text.slice(0, 1500)), item.user_id, item.id, item.hash, item.gen ?? 0),
    logStmt(db, { user_id: item.user_id, item_id: item.id, at: now, from_state: item.state, to_state: item.state, by, note: `detail: ${text.slice(0, 80)}` }),
  ]);
  return res[0].meta.changes > 0;
}
export async function itemLog(db: D1Database, userId: number, id: string): Promise<Record<string, unknown>[]> {
  return (await db.prepare('SELECT at, from_state, to_state, by, note FROM item_log WHERE user_id = ? AND item_id = ? ORDER BY n').bind(userId, id).all<Record<string, unknown>>()).results;
}

/** The card's content was written once and never replaced, by its log: a custom button drawn before buttons carried a revision can only mean what the store holds. */
export async function neverChanged(db: D1Database, item: Item): Promise<boolean> {
  const r = await db.prepare("SELECT SUM(note = 'insert') AS born, SUM(note = 'content changed' OR note LIKE 'reopened: %') AS changed FROM item_log WHERE user_id = ? AND item_id = ?").bind(item.user_id, item.id).first<{ born: number; changed: number }>();
  return r?.born === 1 && r.changed === 0;
}

/** When the card was first inserted, by its log: no button of it is older, also after a reopen, which restarts `first_seen`. Null when the log does not say. */
export async function bornAt(db: D1Database, item: Item): Promise<number | null> {
  return (await db.prepare("SELECT MIN(at) AS at FROM item_log WHERE user_id = ? AND item_id = ? AND note = 'insert'").bind(item.user_id, item.id).first<{ at: number | null }>())?.at ?? null;
}

/** Cards waiting behind the "More (K)" button. */
export async function heldCount(db: D1Database, userId: number): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND held = 1 AND state IN ('new','shown')").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

/** Show up to `n` held cards, most urgent first. Returns how many were released. */
export async function revealHeld(db: D1Database, userId: number, n: number): Promise<number> {
  const r = await db.prepare(`UPDATE items SET held = 0 WHERE user_id = ? AND id IN (SELECT id FROM items WHERE user_id = ? AND held = 1 AND state IN ('new','shown')
    ORDER BY CASE urgency WHEN 'now' THEN 0 WHEN 'today' THEN 1 ELSE 2 END, first_seen LIMIT ?)`).bind(userId, userId, n).run();
  return r.meta.changes;
}

// --- card hygiene: fold what nobody touched, bring it back on request ---
export const FOLD_AFTER_MS = 3 * 86400e3;

/** Open decision cards older than 3 days with no press, comment or reveal by a person in those 3 days leave the chat (the renderer deletes the message). Returns how many. */
export async function foldStale(db: D1Database, userId: number, now: number): Promise<number> {
  const cut = now - FOLD_AFTER_MS;
  const r = await db.prepare(`UPDATE items SET folded_at = ?1 WHERE user_id = ?2 AND kind = 'decision' AND state IN ('new','shown') AND held = 0 AND folded_at IS NULL AND working IS NULL
      AND first_seen <= ?3 AND NOT EXISTS (SELECT 1 FROM item_log l WHERE l.user_id = items.user_id AND l.item_id = items.id AND l.by LIKE 'user:%' AND l.at > ?3)`).bind(now, userId, cut).run();
  return r.meta.changes;
}

/** The standup's button: the oldest `n` folded cards come back as fresh, silent messages. The reveal is logged as the person's touch, so they are not folded again for 3 days. */
export async function unfoldStale(db: D1Database, userId: number, n: number, now: number): Promise<number> {
  const { results } = await db.prepare("SELECT id, state FROM items WHERE user_id = ? AND folded_at IS NOT NULL AND state IN ('new','shown') ORDER BY first_seen LIMIT ?").bind(userId, n).all<{ id: string; state: string }>();
  for (const r of results) {
    await db.batch([
      db.prepare("UPDATE items SET folded_at = NULL, loud = 0, msg_state = 'none', tg_message_id = NULL, rendered_hash = NULL WHERE user_id = ? AND id = ? AND folded_at IS NOT NULL").bind(userId, r.id),
      logStmt(db, { user_id: userId, item_id: r.id, at: now, from_state: r.state as never, to_state: r.state as never, by: `user:${userId}`, note: 'unfold from the standup' }),
    ]);
  }
  return results.length;
}

/** `forget`: the content is no longer known, so the same content posted again is shown again.
 * A job-owned item that no longer applies (the check is green, the meeting is over): state expired, the renderer removes its message. Null-op when it is not open. */
export async function applyExpire(db: D1Database, item: Item, now: number, by: string, note = 'no longer applies', forget = false): Promise<boolean> {
  if (item.state !== 'new' && item.state !== 'shown') return false;
  const res = await db.batch([
    db.prepare(`UPDATE items SET state = 'expired', closed_at = ?${forget ? ", hash = ''" : ''} WHERE user_id = ? AND id = ? AND state IN ('new','shown')`).bind(now, item.user_id, item.id),
    logStmt(db, { user_id: item.user_id, item_id: item.id, at: now, from_state: item.state, to_state: 'expired', by, note }),
  ]);
  return res[0].meta.changes > 0;
}

/** The today-cap's demotion: an open decision moves to another urgency (the dot in its title follows, because its message is edited on the next render). Null-op when it is not an open decision or already there. */
export async function setUrgency(db: D1Database, item: Item, urgency: string, now: number, by: string): Promise<boolean> {
  if (item.kind !== 'decision' || (item.state !== 'new' && item.state !== 'shown') || item.urgency === urgency) return false;
  const res = await db.batch([
    db.prepare('UPDATE items SET urgency = ?, rendered_hash = NULL WHERE user_id = ? AND id = ? AND state IN (\'new\',\'shown\') AND urgency != ?').bind(urgency, item.user_id, item.id, urgency),
    logStmt(db, { user_id: item.user_id, item_id: item.id, at: now, from_state: item.state, to_state: item.state, by, note: `urgency ${item.urgency} -> ${urgency} (today cap)` }),
  ]);
  return res[0].meta.changes > 0;
}


// --- the button grammar: direct transitions, payload flags for the collapsed line ---
const draftIn = (payload: unknown) => JSON.stringify((payload as { draft?: unknown } | null)?.draft ?? null);
/** Null when the card moved on: another state, or not the question (its revision) and draft `item` was read with. The UPDATE itself is conditional on the exact content that was compared. */
export async function applySettle(db: D1Database, item: Item, t: { item: Item; log: LogRow }, ui: Record<string, unknown> = {}, updateKey?: string): Promise<Item | null> {
  const cur = await db.prepare('SELECT hash, payload, gen FROM items WHERE user_id = ? AND id = ?').bind(item.user_id, item.id).first<{ hash: string; payload: string | null; gen: number }>();
  if (!cur || cardRev({ ...item, hash: cur.hash, gen: cur.gen, payload: cur.payload ? JSON.parse(cur.payload) : null }) !== cardRev(item)
    || draftIn(cur.payload ? JSON.parse(cur.payload) : null) !== draftIn(item.payload)) return null;
  const payload = { ...((cur.payload ? JSON.parse(cur.payload) : {}) as Record<string, unknown>), ...ui };
  const res = await db.batch([
    db.prepare(`UPDATE items SET state = ?, snooze_until = ?, closed_at = ?, working = NULL, payload = ?, rendered_hash = NULL WHERE user_id = ? AND id = ? AND state = ? AND hash = ? AND payload IS ? AND gen = ?${updateKey ? ONCE : ''}`)
      .bind(t.item.state, t.item.snooze_until, t.item.closed_at, JSON.stringify(payload), item.user_id, item.id, item.state, cur.hash, cur.payload, cur.gen, ...(updateKey ? [updateKey] : [])),
    logStmt(db, t.log, updateKey),
  ]);
  return res[0].meta.changes ? { ...t.item, payload } : null;
}
export async function lastLog(db: D1Database, item: Item): Promise<(LogRow & { n: number }) | null> {
  return db.prepare('SELECT n, user_id, item_id, at, from_state, to_state, by, note FROM item_log WHERE user_id = ? AND item_id = ? ORDER BY n DESC LIMIT 1').bind(item.user_id, item.id).first<LogRow & { n: number }>();
}
/** Takes back the transition `u` was made from, log row `n`: nothing when anything was logged on the card after it, or the question was asked again since `item` was read. The question that is open again is a new asking of it. */
export async function applyUndo(db: D1Database, item: Item, u: { item: Item; log: LogRow }, n: number, updateKey?: string): Promise<boolean> {
  const res = await db.batch([
    db.prepare(`UPDATE items SET gen = gen + 1, state = ?, snooze_until = NULL, closed_at = NULL, working = NULL, msg_state = CASE WHEN msg_state = 'collapsed' THEN 'live' ELSE msg_state END,
      payload = json_remove(COALESCE(payload, '{}'), '$.ui_undo', '$.ui_effort', '$.drop_reason', '$.answer', '$.answer_label'), rendered_hash = NULL
      WHERE user_id = ? AND id = ? AND state = ? AND gen = ? AND (SELECT MAX(n) FROM item_log WHERE user_id = items.user_id AND item_id = items.id) = ?${updateKey ? ONCE : ''}`)
      .bind(u.item.state, item.user_id, item.id, item.state, item.gen ?? 0, n, ...(updateKey ? [updateKey] : [])),
    logStmt(db, u.log, updateKey),
  ]);
  return res[0].meta.changes > 0;
}
/** Flags the collapsed line reads (undo until, effort window, the effort answer); the message is edited on the next reconcile. */
export async function setUi(db: D1Database, item: Item, ui: Record<string, unknown>): Promise<void> {
  await db.prepare(`UPDATE items SET ${setKeys(Object.keys(ui))}, rendered_hash = NULL WHERE user_id = ? AND id = ?`).bind(...Object.values(ui).map(v => JSON.stringify(v)), item.user_id, item.id).run();
}
/** Recent drops, answers, snoozes and effort answers of this user, without those he took back: a job turns them into check-ins and a mute list. An undo takes back the last change of state before it.
 *  The title and payload are the card's current ones. An answer whose card was reopened with another question since is `superseded`: it comes without them, they belong to the new question. */
export async function recentTaps(db: D1Database, userId: number, since: number): Promise<{ id: string; kind: string; at: number; note: string; title: string; source: string | null; urgency: string; payload: string | null; superseded: number }[]> {
  return (await db.prepare(`SELECT id, kind, at, note, CASE WHEN superseded THEN '' ELSE title END AS title, source, urgency, CASE WHEN superseded THEN NULL ELSE payload END AS payload, superseded FROM (
    SELECT l.item_id AS id, i.kind AS kind, l.at AS at, l.note AS note, i.title AS title, i.source AS source, i.urgency AS urgency, i.payload AS payload,
      l.note LIKE 'answer:%' AND EXISTS (SELECT 1 FROM item_log q WHERE q.user_id = l.user_id AND q.item_id = l.item_id AND q.n > l.n AND q.note LIKE 'reopened: %') AS superseded
    FROM item_log l JOIN items i ON i.user_id = l.user_id AND i.id = l.item_id
    WHERE l.user_id = ? AND l.at >= ? AND (l.note LIKE 'drop:%' OR l.note LIKE 'answer:%' OR l.note LIKE 'effort:%' OR l.note LIKE 'snooze:%')
      AND NOT EXISTS (SELECT 1 FROM item_log u WHERE u.user_id = l.user_id AND u.item_id = l.item_id AND u.n > l.n AND u.note = 'undo'
        AND NOT EXISTS (SELECT 1 FROM item_log m WHERE m.user_id = l.user_id AND m.item_id = l.item_id AND m.n > l.n AND m.n < u.n AND m.from_state IS NOT m.to_state))
    ORDER BY l.at LIMIT 500)`).bind(userId, since).all()).results as never;
}
