// A reply to an item message, or a custom button: an inbound event that carries the item from the STORE (a rich message has no
// `text` field to quote), the item moves to "working", the line collapses. Owner only: the gate in app.ts drops everyone else before this runs.
import type { Item } from './contract.ts';
import { cards } from './cardconfig.ts';
import { draftOf, replyOf } from './drafts.ts';
import { cardRev } from './grammar.ts';
import { reconcile } from './reconcile.ts';
import { S, t } from './strings.ts';
import { isWorking } from './fsm.ts';
import { applyWork, getByMessage, markedBy, markedOnce } from './store.ts';
import type { Tg } from './tg.ts';

const KIND_KEY: Record<Item['kind'], string> = { decision: 'kind_decision', inbox: 'kind_inbox', digest: 'kind_digest', incident: 'kind_incident', meeting: 'kind_meeting' };
// The instruction of a custom button runs with these limits written into the request itself (a deployment may translate the line).
export const draftOnly = () => S.draft_only;

export interface ItemEvent {
  id: number; at: number; text: string; quoted: string;
  from: { id: number; name: string }; item: { id: string; kind: Item['kind']; title: string; /** cardRev of the card as it was read for this job */ rev?: string }; action?: string; files?: { file_id: string; kind: string; size?: number; name?: string; mime?: string }[];
}

export function context(item: Item): string {
  return `${S[KIND_KEY[item.kind]]} "${item.title}" (id ${item.id})${item.body ? `\n${item.body}` : ''}`.slice(0, 1500);
}

/** The card a job is about, with the revision it was read at. */
export const about = (item: Item): ItemEvent['item'] => ({ id: item.id, kind: item.kind, title: item.title, rev: cardRev(item) });

/** The card is already working: its job must go out even when this render fails, the next one catches up. */
const showWorking = (db: D1Database, tg: Tg, userId: number, now: number, tz: string) => reconcile(db, tg, userId, now, tz).catch(e => console.error('render of a working card failed', e));

/** Marks the card for a button's job. False on a repeat press; true again for the press that made the mark and then failed before its job was stored. */
const markWorking = async (db: D1Database, item: Item, text: string, now: number, userId: number, note: string, updateKey?: string) =>
  await applyWork(db, item, text, now, `user:${userId}`, note, true, updateKey) || (!!updateKey && await markedBy(db, item, note, updateKey));

/** A reply to message `messageId` of this user. Null only when the message is not an item of theirs; a failure throws, so a card reply never passes for a chat message. */
export async function replyEvent(db: D1Database, tg: Tg, q: { userId: number; name: string; messageId: number; text: string; eventId: number; files?: ItemEvent['files']; updateKey?: string }, now: number, tz: string): Promise<ItemEvent | null> {
  const item = await getByMessage(db, q.userId, q.messageId);
  if (!item) return null;
  // A reply to a card that carries a drafted answer is an instruction to REWRITE it: its own action, the text (or the voice note) is the instruction.
  // The mark on the card keeps which of the two it was: when the job could not be stored, the same reply comes again and finds the card «working», no longer open.
  const mark = q.updateKey && `fix ${q.updateKey}`, again = !!mark && await markedOnce(db, item, mark);
  const fix = again || (cards.fix !== false && item.kind === 'decision' && ['new', 'shown'].includes(item.state) && (!!draftOf(item) || !!replyOf(item)));
  const files = q.files ?? [], said = q.text.trim() || (files.some(f => f.kind === 'voice') ? S.voice_note : files.map(f => `📎 ${f.name ?? f.kind}`).join(', '));
  if (!(again && isWorking(item)) && await applyWork(db, item, fix ? t('fixing', { said }).slice(0, 80) : said, now, `user:${q.userId}`, 'reply', false, fix ? mark : q.updateKey)) {
    await showWorking(db, tg, q.userId, now, tz);
  }
  return { id: q.eventId, at: now, text: fix ? `${FIX_HEAD}\n${q.text}` : q.text, quoted: context(item), from: { id: q.userId, name: q.name }, item: about(item), ...(files.length ? { files } : {}), ...(fix ? { action: 'reply_fix' } : {}) };
}

export const REPLY_HEAD = 'reply_draft', FIX_HEAD = 'reply_fix';   // first line of the event text: the runner reads the verb from it, never from the model

/** The reply button: the card goes "working" and a P1 job writes the reply text. Null on a repeat press. The job reads and writes a file; a plain script makes the mail draft. */
export async function replyDraftEvent(db: D1Database, tg: Tg, item: Item, who: { userId: number; name: string }, now: number, tz: string, updateKey?: string): Promise<ItemEvent | null> {
  if (!(await markWorking(db, item, S.writing_reply, now, who.userId, 'button rp', updateKey))) return null;
  await showWorking(db, tg, who.userId, now, tz);
  return { id: now, at: now, text: REPLY_HEAD, quoted: context(item), from: { id: who.userId, name: who.name }, action: 'reply_draft', item: about(item) };
}

/** A custom button pressed: null on a repeat press (already working on that instruction). */
export async function buttonEvent(db: D1Database, tg: Tg, item: Item, c: { id: string; label: string; instruction: string }, who: { userId: number; name: string }, now: number, tz: string, updateKey?: string): Promise<ItemEvent | null> {
  if (!(await markWorking(db, item, c.instruction, now, who.userId, `button ${c.id}`, updateKey))) return null;
  await showWorking(db, tg, who.userId, now, tz);
  return { id: now, at: now, text: `${c.instruction}\n\n${draftOnly()}`, quoted: context(item), from: { id: who.userId, name: who.name }, action: c.id, item: about(item) };
}
