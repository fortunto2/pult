// Send-on-confirm for drafts of outgoing mail. The one card button that sends something: a draft, after two taps by the owner, from the runner, as stored.
// The worker never holds mail credentials. It shows the draft (payload.draft, pushed by the runner), runs the two-step confirm, records the send (draft_sends = audit +
// idempotency key) and queues an owner event that the runner hands to a plain send script: no model sees the mail between the tap and the send.
import type { Item } from './contract.ts';
import { cards } from './cardconfig.ts';
import { settle } from './fsm.ts';
import { digest14 } from './grammar.ts';
import { applySettle, getItem, setKeys } from './store.ts';
import { S, t } from './strings.ts';
import { parts } from './tz.ts';

/** The label of a draft account on the card: the configured one, else the key itself. */
export const accountLabel = (key: string) => cards.accountLabels[key] ?? key;
export const DEFAULT_SENDS_PER_DAY = 10;
export const CONFIRM_TTL_MS = 10 * 60e3;   // an open confirm question goes back to the plain card after this long

export interface DraftInfo { account: string; id: string; to: string; cc: string; subject: string; body: string; more: number; attachments: string[]; hash: string; task?: { ref: string; ball: string }; missing?: string }
export type DraftPhase = 'ready' | 'confirm' | 'sending' | 'sent' | 'failed' | 'refused';
export interface DraftState { s: DraftPhase; at: number; note?: string; to?: string }
export const draftOf = (item: Item): DraftInfo | null => ((item.payload as { draft?: DraftInfo } | null)?.draft ?? null);
export const phaseOf = (item: Item): DraftState => ((item.payload as { draft_state?: DraftState } | null)?.draft_state ?? { s: 'ready', at: 0 });
/** What «Yes, send» answers: this very question, about this account, provider draft and content, asked at this moment. The button carries it, so a Yes of an earlier question sends nothing, also when the content is the same. */
export const confirmToken = (item: Item): string => { const d = draftOf(item); return digest14(JSON.stringify([d?.account, d?.id, d?.hash, phaseOf(item).at])); };

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
/** What the runner pushes: validated again here, the account and ids are closed sets and shapes. The hash is the runner's (sha256 over to, cc, subject, body and attachment names). */
export function parseDraft(raw: unknown): DraftInfo | string {
  const b = (raw ?? {}) as Record<string, unknown>;
  const account = String(b.account ?? '');
  const known = Object.keys(cards.accountLabels);
  if (known.length ? !known.includes(account) : !/^[a-z0-9_-]{1,16}$/.test(account)) return `account: ${known.length ? known.join('|') : '[a-z0-9_-]{1,16}'}`;
  const id = String(b.id ?? '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return 'id: the mail provider\'s draft id';
  const hash = String(b.hash ?? '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return 'hash: sha256 hex';
  const to = str(b.to, 500), cc = str(b.cc ?? '', 500), subject = str(b.subject ?? '', 300), body = str(b.body ?? '', 3600);
  if (!to || !to.trim()) return 'to: required, up to 500 chars';
  if (cc === null || subject === null || body === null) return 'cc/subject/body too long';
  const more = Math.floor(Number(b.more ?? 0));
  if (!(more >= 0 && more <= 20)) return 'more: 0..20';
  const att = Array.isArray(b.attachments) ? b.attachments : [];
  if (att.length > 20 || att.some(a => typeof a !== 'string' || a.length > 120)) return 'attachments: up to 20 names';
  let task: DraftInfo['task'];
  if (b.task !== undefined && b.task !== null) {
    const t = b.task as Record<string, unknown>;
    if (typeof t.ref !== 'string' || !/^[a-z0-9][a-z0-9-]{0,60}(#\d{1,3})?$/.test(t.ref) || typeof t.ball !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(t.ball)) return 'task: {ref: topic[#n], ball: who}';
    task = { ref: t.ref, ball: t.ball };
  }
  const missing = str(b.missing ?? '', 300);
  if (missing === null) return 'missing: up to 300 chars';
  return { account, id, to: to.trim(), cc: cc.trim(), subject: subject.trim(), body, more, attachments: att as string[], hash, ...(task ? { task } : {}), ...(missing.trim() ? { missing: missing.trim() } : {}) };
}

// A reply drafted for a chat or social card. No send path exists and none is added: the text is shown with a copy button, the owner sends it himself.
export interface ReplyDraft { text: string; hash: string; missing?: string; at: number }
export const replyOf = (item: Item): ReplyDraft | null => ((item.payload as { reply?: ReplyDraft } | null)?.reply ?? null);
export const COPY_MAX = 256;   // Bot API: a copy_text button holds 1-256 characters
export function parseReply(raw: unknown, now: number): ReplyDraft | string {
  const b = (raw ?? {}) as Record<string, unknown>;
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text || text.length > 3500) return 'text: 1..3500 chars';
  const hash = String(b.hash ?? '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return 'hash: sha256 hex';
  const missing = typeof b.missing === 'string' ? b.missing.trim() : '';
  if (missing.length > 300) return 'missing: up to 300 chars';
  return { text, hash, at: now, ...(missing ? { missing } : {}) };
}

interface Guard { sql: string; args: unknown[] }
const OPEN: Guard = { sql: "state IN ('new','shown')", args: [] };
/** Every step of a send is one write from the exact state it was decided on: this draft in this phase, entered at this moment (so this very question). Zero rows: somebody was faster, read the card again.
 *  A new `draft` replaces whatever is there. Only the named keys of the payload are written. */
function phaseStmt(db: D1Database, item: Item, draft: DraftInfo | undefined, state: DraftState, extra: Record<string, unknown> = {}, guard?: Guard): D1PreparedStatement {
  const had = draftOf(item), ph = (item.payload as { draft_state?: DraftState } | null)?.draft_state, set: Record<string, unknown> = { ...(draft ? { draft } : {}), ...extra, draft_state: state };
  const from: [string, unknown][] = draft ? [] : [['draft.account', had?.account], ['draft.id', had?.id], ['draft.hash', had?.hash], ['draft_state.s', ph?.s], ['draft_state.at', ph?.at]];
  return db.prepare(`UPDATE items SET ${setKeys(Object.keys(set))} WHERE user_id = ? AND id = ?${from.map(([k]) => ` AND json_extract(payload, '$.${k}') IS ?`).join('')}${guard ? ` AND ${guard.sql}` : ''}`)
    .bind(...Object.values(set).map(v => JSON.stringify(v)), item.user_id, item.id, ...from.map(([, v]) => v ?? null), ...(guard?.args ?? []));
}
const logStmt = (db: D1Database, item: Item, now: number, note: string) =>
  db.prepare('INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note) SELECT ?,?,?,?,?,?,? WHERE changes() > 0').bind(item.user_id, item.id, now, item.state, item.state, 'draft', note);
async function patch(db: D1Database, item: Item, draft: DraftInfo | undefined, state: DraftState, now: number, note: string | null, o: { extra?: Record<string, unknown>; guard?: Guard; redraw?: boolean } = {}): Promise<boolean> {
  return (await db.batch([phaseStmt(db, item, draft, state, o.extra, o.guard), ...(note ? [logStmt(db, item, now, note)] : []),
    ...(o.redraw ? [db.prepare('UPDATE items SET rendered_hash = NULL WHERE user_id = ? AND id = ? AND changes() > 0').bind(item.user_id, item.id)] : [])]))[0].meta.changes > 0;
}

/** The runner attaches (or refreshes) the draft shown in a card. `changed` is false when the same content is already there (the caller then sends no continuation again). */
export async function attachDraft(db: D1Database, item: Item, draft: DraftInfo, now: number, ring = false): Promise<{ ok: boolean; changed: boolean }> {
  const had = draftOf(item);
  const same = !!had && had.hash === draft.hash && JSON.stringify(had) === JSON.stringify(draft);
  if (same && phaseOf(item).s !== 'refused') return { ok: true, changed: false };
  const ok = await patch(db, item, draft, { s: 'ready', at: now }, now, `draft attached ${draft.account}:${draft.id} ${draft.hash.slice(0, 8)}`, { extra: ring ? { ring_at: now } : {}, guard: OPEN });
  return { ok, changed: true };
}

/** The reply text of a chat card (the runner pushes it). `ring`: the card is sent again with a notification (render.ts), once. */
export async function attachReply(db: D1Database, item: Item, reply: ReplyDraft, now: number, ring = false): Promise<{ ok: boolean; changed: boolean }> {
  const had = replyOf(item);
  if (had && had.hash === reply.hash && (had.missing ?? '') === (reply.missing ?? '')) return { ok: true, changed: false };
  const set = { reply, ...(ring ? { ring_at: now } : {}) };
  const res = await db.batch([
    db.prepare(`UPDATE items SET ${setKeys(Object.keys(set))} WHERE user_id = ? AND id = ?`).bind(...Object.values(set).map(v => JSON.stringify(v)), item.user_id, item.id),
    logStmt(db, item, now, `reply drafted ${reply.hash.slice(0, 8)}`),
  ]);
  return { ok: res[0].meta.changes > 0, changed: true };
}

export async function sendsToday(db: D1Database, now: number, tz: string): Promise<number> {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  const sinceMidnight = (Number(p.hour) % 24) * 3600e3 + Number(p.minute) * 60e3 + Number(p.second) * 1000;
  return (await db.prepare("SELECT COUNT(*) AS n FROM draft_sends WHERE created_at >= ? AND state IN ('queued','sending','sent')").bind(now - sinceMidnight).first<{ n: number }>())?.n ?? 0;
}

export type Tap = { toast: string; render: boolean; event?: { row: number } };
const NOT_NOW = () => S.not_allowed;

/** A tap decides on the card as it was read and writes only over that. A lost write (null) is decided again on the card as it is now, which is then also shown. */
async function tapOn(db: D1Database, item: Item, step: (i: Item) => Promise<Tap | null>): Promise<Tap> {
  for (let n = 0, cur: Item | null = item; n < 5 && cur; n++, cur = await getItem(db, item.user_id, item.id)) { const r = await step(cur); if (r) return n ? { ...r, render: true } : r; }
  return { toast: S.tap_outdated, render: true };
}

/** Step 1 "Send": the card turns into the question "Really send to <To>?". Nothing is queued yet. */
export async function tapSend(db: D1Database, item: Item, now: number): Promise<Tap> {
  const d = draftOf(item);
  if (!d || !['new', 'shown'].includes(item.state)) return { toast: NOT_NOW(), render: false };
  const ph = phaseOf(item).s;
  if (ph === 'sending') return { toast: S.send_already_sending, render: false };
  if (ph === 'sent') return { toast: S.send_already_sent, render: false };
  if (!(await patch(db, item, undefined, { s: 'confirm', at: now }, now, 'confirm asked', { guard: OPEN }))) return { toast: S.tap_outdated, render: true };   // another draft may be there now: he presses Send again under the one he sees
  return { toast: t('send_confirm_q', { to: d.to }).slice(0, 190), render: true };
}

/** Says «cancelled» only when this write closed the question and no other card has this very mail on its way or sent. The same mail may be asked about on another card, where a Yes is being handled at this moment:
 *  every open question about it is closed in the same batch, so that Yes finds none. A closed card gets no log line: its Undo answers to the last one. */
export const tapCancel = (db: D1Database, item: Item, now: number): Promise<Tap> => tapOn(db, item, async cur => {
  const ph = phaseOf(cur).s;
  if (!draftOf(cur) || ph !== 'confirm') return { toast: ph === 'sending' ? S.send_already_sending : ph === 'sent' ? S.send_already_sent : S.already_handled, render: false };
  const d = draftOf(cur)!, key = [cur.user_id, d.account, d.hash, d.id, scopedId(cur.user_id, d)], out = (await ownSend(db, cur.user_id, d))?.state ?? '';
  const sent = out === 'sent' ? S.send_already_sent : out === 'queued' || out === 'sending' ? S.send_already_sending : null;
  const none: Guard = { sql: "NOT EXISTS (SELECT 1 FROM draft_sends WHERE user_id = ? AND account = ? AND hash = ? AND draft_id IN (?, ?) AND state IN ('queued','sending','sent'))", args: key };
  const others = `user_id = ? AND id != ? AND json_extract(payload, '$.draft_state.s') = 'confirm' AND json_extract(payload, '$.draft.account') = ? AND json_extract(payload, '$.draft.id') = ? AND json_extract(payload, '$.draft.hash') = ? AND changes() > 0`;
  const mail = [cur.user_id, cur.id, d.account, d.id, d.hash], ready: DraftState = { s: 'ready', at: now };
  const res = await db.batch([
    phaseStmt(db, cur, undefined, ready, {}, sent ? undefined : none),
    db.prepare(`INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note) SELECT user_id, id, ?, state, state, 'draft', 'confirm cancelled' FROM items WHERE (user_id = ? AND id = ? AND changes() > 0) OR (state IN ('new','shown','snoozed') AND ${others})`).bind(now, cur.user_id, cur.id, ...mail),
    db.prepare(`UPDATE items SET ${setKeys(['draft_state'])}, rendered_hash = NULL WHERE ${others}`).bind(JSON.stringify(ready), ...mail),
  ]);
  return res[0].meta.changes ? { toast: sent ?? S.cancelled, render: true } : null;
});

// The table's UNIQUE (draft_id, hash) knows no account, and SQLite cannot drop it without rebuilding the table. When another account's row holds the pair, this one is stored as
// `<owner>/<account>/<id>` (a provider's id has no slash, see parseDraft); every read outside these two functions gets the provider's id back (plainId).
const scopedId = (userId: number, d: DraftInfo) => `${userId}/${d.account}/${d.id}`;
const plainId = (r: SendRow): SendRow => ({ ...r, draft_id: r.draft_id.slice(r.draft_id.lastIndexOf('/') + 1) });
const ownSend = (db: D1Database, userId: number, d: DraftInfo) => db.prepare('SELECT id, state FROM draft_sends WHERE user_id = ? AND account = ? AND hash = ? AND draft_id IN (?, ?)')
  .bind(userId, d.account, d.hash, d.id, scopedId(userId, d)).first<{ id: number; state: string }>();

/** Step 2 "Yes, send": the callback carries the token of the question it was drawn for (confirmToken), and only the open one counts. A button from before tokens carries 12 hex of the content hash, which never equals one. The open question is used up and the send row made or taken again in one batch, so a Cancel, another draft or a second Yes in between leaves nothing to queue. The row is the idempotency key: one per owner, account, provider draft and content (ownSend). */
export const tapConfirm = (db: D1Database, item: Item, token: string, now: number, tz: string, cap: number): Promise<Tap> => tapOn(db, item, cur => confirmOn(db, cur, token, now, tz, cap));
async function confirmOn(db: D1Database, item: Item, token: string, now: number, tz: string, cap: number): Promise<Tap | null> {
  const d = draftOf(item), ph = phaseOf(item);
  if (!d || !['new', 'shown'].includes(item.state)) return { toast: NOT_NOW(), render: false };
  if (ph.s === 'sending') return { toast: S.send_already_sending, render: false };
  if (ph.s === 'sent') return { toast: S.send_already_sent, render: false };
  if (ph.s !== 'confirm' || now - ph.at > CONFIRM_TTL_MS) {
    if (ph.s === 'confirm' && !(await patch(db, item, undefined, { s: 'ready', at: now }, now, 'confirm expired'))) return null;
    return { toast: S.send_confirm_expired, render: ph.s === 'confirm' };
  }
  if (token !== confirmToken(item)) return { toast: S.tap_outdated, render: true };
  const prev = await ownSend(db, item.user_id, d);
  if (prev && (prev.state === 'sent')) return await patch(db, item, undefined, { s: 'sent', at: now, to: d.to }, now, 'tap on a sent draft') ? { toast: S.send_already_sent, render: true } : null;
  if (prev && (prev.state === 'queued' || prev.state === 'sending')) return { toast: S.send_already_sending, render: false };
  if ((await sendsToday(db, now, tz)) >= cap) {
    return await patch(db, item, undefined, { s: 'ready', at: now, note: t('send_cap_note', { cap }) }, now, 'daily cap') ? { toast: t('send_cap_toast', { cap }), render: true } : null;
  }
  // a failed or refused earlier try for the same draft and content (a Bcc removed since, a network error) is the same row again, and the runner re-checks everything;
  // it may have been from another card: this one is closed by the result
  const key = [item.user_id, d.account, d.hash, d.id, scopedId(item.user_id, d)], task = JSON.stringify(d.task ?? null);
  const free: Guard = prev ? { sql: "EXISTS (SELECT 1 FROM draft_sends WHERE id = ? AND state IN ('failed','refused'))", args: [prev.id] }
    : { sql: 'NOT EXISTS (SELECT 1 FROM draft_sends WHERE user_id = ? AND account = ? AND hash = ? AND draft_id IN (?, ?))', args: key };
  const res = await db.batch([
    phaseStmt(db, item, undefined, { s: 'sending', at: now }, {}, { sql: `${OPEN.sql} AND ${free.sql}`, args: free.args }),
    prev ? db.prepare("UPDATE draft_sends SET state = 'queued', reason = NULL, item_id = ?, to_addr = ?, cc = ?, subject = ?, task = ?, updated_at = ? WHERE id = ? AND changes() > 0").bind(item.id, d.to, d.cc, d.subject, task, now, prev.id)
      : db.prepare(`INSERT INTO draft_sends (user_id, item_id, account, draft_id, hash, to_addr, cc, subject, task, state, created_at, updated_at)
          SELECT ?,?,?, CASE WHEN EXISTS (SELECT 1 FROM draft_sends WHERE draft_id = ? AND hash = ?) THEN ? ELSE ? END, ?,?,?,?,?,'queued',?,? WHERE changes() > 0`)   // the plain id may be taken by another account's send
        .bind(item.user_id, item.id, d.account, d.id, d.hash, scopedId(item.user_id, d), d.id, d.hash, d.to, d.cc, d.subject, task, now, now),
    db.prepare(`INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note) SELECT ?,?,?,?,?,'draft','send queued #' || ${prev ? '?' : 'last_insert_rowid()'} WHERE changes() > 0`)
      .bind(item.user_id, item.id, now, item.state, item.state, ...(prev ? [prev.id] : [])),
  ]);
  if (!res[0].meta.changes) return null;
  return { toast: S.sending_toast, render: true, event: { row: prev ? prev.id : Number(res[1].meta.last_row_id) } };
}

export interface SendRow { id: number; user_id: number; item_id: string; account: string; draft_id: string; hash: string; to_addr: string; cc: string | null; subject: string | null; state: string; reason: string | null; gmail_id: string | null; event_id: number | null; lease_id?: string | null /* who got the permission to send, see claimSend */; created_at: number; updated_at: number; sent_at: number | null; task?: string | null /* JSON of the approved draft's task, 'null' for none; NULL: a row from before the column */ }
export const getSend = async (db: D1Database, id: number): Promise<SendRow | null> => { const r = await db.prepare('SELECT * FROM draft_sends WHERE id = ?').bind(id).first<SendRow>(); return r && plainId(r); };

/** Which run of which job is speaking: the event and the lease it was pulled with. A job that is leased again is another run. */
export interface Run { event_id?: unknown; lease_id?: unknown }
const runOf = (r: Run) => ({ event: Number(r.event_id) || null, lease: typeof r.lease_id === 'string' && r.lease_id ? r.lease_id : null });
const HOLDS = "EXISTS (SELECT 1 FROM events WHERE id = ? AND status = 'running' AND lease_id = ?)";   // the job is leased to this very run

/** The runner asks to start: queued -> sending (the state is on record BEFORE the Gmail call). One Yes of the owner is one permission: `ok: true` comes only with this step, once, to the run that made it.
 *  `recover`: an earlier attempt ended without a word, so the mail may be out. With `ok: true` (he said Yes again) look in the sent folder before sending. With `ok: false` the run that had the permission is gone and this one
 *  only looks: it reports `sent` when the mail is there and `failed` when it is not, and never sends. `ok: false` alone: another run is at it, or the send is over.
 *  A run that does not give its lease can start a send; it can never take one over. */
export async function claimSend(db: D1Database, id: number, eventId: number | null, now: number, leaseId?: string | null): Promise<{ ok: boolean; state: string; recover?: boolean }> {
  const { event, lease } = runOf({ event_id: eventId, lease_id: leaseId }), mine = event && lease ? { sql: ` AND ${HOLDS}`, args: [event, lease] } : { sql: '', args: [] };
  const row = await getSend(db, id);
  if (row?.state === 'queued') {
    const r = await db.prepare(`UPDATE draft_sends SET state = 'sending', event_id = ?, lease_id = ?, updated_at = ? WHERE id = ? AND state = 'queued' AND lease_id IS ?${mine.sql}`)
      .bind(event, mine.sql ? lease : '', now, id, row.lease_id ?? null, ...mine.args).run();
    if (r.meta.changes) return { ok: true, state: 'sending', ...(row.lease_id != null ? { recover: true } : {}) };
  } else if (row?.state === 'sending' && mine.sql) {
    const r = await db.prepare(`UPDATE draft_sends SET event_id = ?, lease_id = ?, updated_at = ? WHERE id = ? AND state = 'sending'${mine.sql}
      AND NOT EXISTS (SELECT 1 FROM events WHERE id = draft_sends.event_id AND id != ? AND status = 'running' AND leased_until > ? AND (draft_sends.lease_id = '' OR lease_id = draft_sends.lease_id))`)
      .bind(event, lease, now, id, ...mine.args, event, now).run();
    if (r.meta.changes) return { ok: false, state: 'sending', recover: true };
  }
  return { ok: false, state: (await getSend(db, id))?.state ?? 'missing' };
}

/** What a send has to do with the draft a card carries now: the approved one, a later version of it (the runner attaches a changed draft, then refuses), or another mail. */
export function relation(row: SendRow, d: DraftInfo | null): 'same' | 'newer' | 'other' {
  return !d || d.account !== row.account || d.id !== row.draft_id ? 'other' : d.hash === row.hash ? 'same' : 'newer';
}

/** The runner's verdict, about the draft that was approved. sent: the card collapses to "Sent HH:MM → To" and the item is settled, but a card that carries another draft by now stays open and says an earlier one went out.
 *  refused/failed: the card returns with the reason (a changed draft arrives through attachDraft first); nothing on a card that moved on to another mail.
 *  A send on record as sent is never downgraded. A repeated report about one, whatever it says, only closes a card that still shows «Sending…» for it, with the time it went out.
 *  A failure counts only from the run that has the send (`event_id` and `lease_id`, see recordVerdict); `stale`: it came from another one and changed nothing.
 *  `seen`: the verdict is a guess about the send as it was read (nobody took it in time), and nothing when it has moved on since. */
export async function finishSend(db: D1Database, id: number, b: { state?: string; reason?: string; gmail_id?: string } & Run, now: number, tz: string, seen?: Pick<SendRow, 'state' | 'updated_at'>): Promise<{ ok: boolean; item?: Item; stale?: boolean }> {
  if (!['sent', 'refused', 'failed'].includes(String(b.state))) return { ok: false };
  const row = await recordVerdict(db, id, b, now, seen);
  if (!row) return { ok: false };
  if (row === 'stale') return { ok: false, stale: true };
  const known = row.state === 'sent', sentAt = known ? row.sent_at ?? now : now;   // `row` is what the verdict was written over
  const state = known ? 'sent' : String(b.state), reason = known ? null : String(b.reason ?? '').slice(0, 300) || null;
  if (known) {
    const card = await getItem(db, row.user_id, row.item_id);
    if (!card || phaseOf(card).s !== 'sending' || relation(row, draftOf(card)) !== 'same') return { ok: true };
  }
  const first = await getItem(db, row.user_id, row.item_id);
  if (!first) return { ok: true };
  const note = state === 'sent' ? `sent ${row.account}:${row.draft_id} -> ${row.to_addr}` : `${state}: ${reason ?? ''}`;
  // the history of the card keeps every verdict, also one its message no longer shows; a repeated report adds only what is missing
  if (!known || !(await db.prepare('SELECT 1 AS x FROM item_log WHERE user_id = ? AND item_id = ? AND note = ?').bind(first.user_id, first.id, note).first()))
    await db.prepare('INSERT INTO item_log (user_id, item_id, at, from_state, to_state, by, note) VALUES (?,?,?,?,?,?,?)').bind(first.user_id, first.id, now, first.state, first.state, 'draft', note).run();
  for (let i = 0; i < 3; i++) {   // again when a job changed the card between the read and the write
    const item = await getItem(db, row.user_id, row.item_id);
    if (state !== 'sent' && (await getSend(db, id))?.state === 'sent') break;   // it went out after all: that report closes the card
    if (!item || await settleSend(db, item, row, state, reason, now, tz, sentAt)) break;
  }
  return { ok: true, item: (await getItem(db, row.user_id, row.item_id)) ?? undefined };
}

/** Writes the verdict over the row as it was read, and returns that row. «sent» is a fact: it wins over everything, from any run, and is final (it comes back unwritten). Null: no such send, or not the one the caller saw.
 *  A failure or a refusal is the word of one run. It counts from the run that has the send, or, while the send is still queued, from a run that holds its job now and is not the earlier attempt; else 'stale'. Only that word ends the attempt
 *  (`lease_id` goes): after any other end the next claim is told to look in the sent folder. A run that does not give its lease is believed only about a send that no run with a lease has taken. */
async function recordVerdict(db: D1Database, id: number, b: { state?: string; reason?: string; gmail_id?: string } & Run, now: number, seen?: Pick<SendRow, 'state' | 'updated_at'>): Promise<SendRow | 'stale' | null> {
  const reason = String(b.reason ?? '').slice(0, 300) || null, { event, lease } = runOf(b);
  const from: Guard = seen ? { sql: '1', args: [] } : !(event && lease) ? { sql: "IFNULL(lease_id, '') = ''", args: [] }
    : { sql: `CASE WHEN state = 'queued' THEN NOT (event_id IS ? AND lease_id IS ?) AND ${HOLDS} ELSE event_id IS ? AND lease_id IS ? END`, args: [event, lease, event, lease, event, lease] };
  const ended = !seen && event && lease ? "CASE WHEN state = 'queued' THEN lease_id END" : 'lease_id';
  for (let i = 0; i < 5; i++) {
    const row = await getSend(db, id);
    if (!row || (seen && (row.state !== seen.state || row.updated_at !== seen.updated_at))) return null;
    if (row.state === 'sent') return row;
    if (b.state !== 'sent' && !(await db.prepare(`SELECT 1 AS x FROM draft_sends WHERE id = ? AND ${from.sql}`).bind(id, ...from.args).first())) return 'stale';
    const r = b.state === 'sent'
      ? await db.prepare("UPDATE draft_sends SET state = 'sent', reason = ?, gmail_id = COALESCE(?, gmail_id), updated_at = ?, sent_at = ? WHERE id = ? AND state != 'sent'").bind(reason, b.gmail_id ?? null, now, now, id).run()
      : await db.prepare(`UPDATE draft_sends SET state = ?, reason = ?, gmail_id = COALESCE(?, gmail_id), updated_at = ?, lease_id = ${ended} WHERE id = ? AND state = ? AND updated_at = ? AND state != 'sent' AND ${from.sql}`).bind(b.state, reason, b.gmail_id ?? null, now, id, row.state, row.updated_at, ...from.args).run();
    if (r.meta.changes) return row;
  }
  throw new Error(`send ${id} keeps changing, its result is not written`);
}

/** One attempt to bring the card in line with a finished send. False: the card changed underneath, read it again. */
async function settleSend(db: D1Database, item: Item, row: SendRow, state: string, reason: string | null, now: number, tz: string, sentAt: number): Promise<boolean> {
  const rel = relation(row, draftOf(item)), ph = phaseOf(item), busy = ph.s === 'sending' || ph.s === 'sent';
  if (state !== 'sent') {
    if (rel === 'other' || (rel === 'newer' && (busy || ph.s === 'confirm'))) return true;
    return patch(db, item, undefined, { s: state === 'refused' ? 'refused' : 'failed', at: now, note: reason ?? '' }, now, null, { guard: { sql: "NOT EXISTS (SELECT 1 FROM draft_sends WHERE id = ? AND state = 'sent')", args: [row.id] } });
  }
  if (rel === 'same') {
    const sent: DraftState = { s: 'sent', at: sentAt, to: row.to_addr }, st = settle(item, 'done', now, 'draft', 'done');
    if (st) return !!(await applySettle(db, item, st, { draft_state: sent }));
    return patch(db, item, undefined, sent, now, null, { redraw: true });   // closed or put off meanwhile: only its line changes
  }
  if (!draftOf(item) || busy || !['new', 'shown', 'snoozed'].includes(item.state)) return true;
  const other = t('sent_other', { to: row.to_addr, time: parts(now, tz).hm });   // before he sends the second one he should know about the first: an open question goes back to the plain card
  return patch(db, item, undefined, { s: ph.s === 'confirm' ? 'ready' : ph.s, at: now, note: [ph.note, other].filter(Boolean).join('. ') }, now, null);
}

export async function listSends(db: D1Database, limit = 30): Promise<SendRow[]> {
  return (await db.prepare('SELECT * FROM draft_sends ORDER BY id DESC LIMIT ?').bind(Math.min(Math.max(limit, 1), 200)).all<SendRow>()).results.map(plainId);
}

export const STALE_SEND_MS = 30 * 60e3;
/** Hourly: a send that never reached the runner, or one it started and never recorded, goes back to the card as "failed" (never silently resent: the runner checks the draft and the sent folder first).
 *  A send that went out while its card still says «Sending…» (the worker stopped, or lost every write, between the two) closes that card. */
export async function expireStaleSends(db: D1Database, now: number, tz: string): Promise<number> {
  const { results } = await db.prepare("SELECT id, state, updated_at FROM draft_sends WHERE state IN ('queued','sending') AND updated_at < ?").bind(now - STALE_SEND_MS).all<{ id: number; state: string; updated_at: number }>();
  let n = 0;
  for (const r of results) {
    const reason = r.state === 'queued' ? S.send_stale_queued : S.send_stale_sending;
    if ((await finishSend(db, r.id, { state: 'failed', reason }, now, tz, r)).ok) n++;
  }
  const { results: sent } = await db.prepare(`SELECT s.id FROM draft_sends s JOIN items i ON i.user_id = s.user_id AND i.id = s.item_id
    WHERE s.state = 'sent' AND json_extract(i.payload, '$.draft_state.s') = 'sending'`).all<{ id: number }>();
  for (const r of sent) if ((await finishSend(db, r.id, { state: 'sent' }, now, tz)).item) n++;
  return n;
}
