// A button press. Identity first (the owner only), then the item by short id.
// callback_data is never trusted: the action must be in the item's stored list; a custom button's instruction is looked up here, never read from callback_data.
import { ACTIONS } from './contract.ts';
import { cards } from './cardconfig.ts';
import { DEFAULT_SENDS_PER_DAY, draftOf, finishSend, phaseOf, tapCancel, tapConfirm, tapSend } from './drafts.ts';
import { cardRev, digest14, undoRev } from './grammar.ts';
import { canReply, keyboard, renderKey, sendable, textIsCurrent, REVEAL, STALE, SNOOZE_BACK, SNOOZE_MENU } from './render.ts';
import { eventByUpdate } from './queue.ts';
import { reconcile } from './reconcile.ts';
import { firstFreeDay } from './protected.ts';
import { deadlineToast, grammarTap, isGrammarTap } from './taps.ts';
import { deadlineOf } from './fsm.ts';
import { about, buttonEvent, replyDraftEvent, type ItemEvent } from './replies.ts';
import { applyAction, getByShort, markedBy, neverChanged, revealHeld, tapDone, unfoldStale } from './store.ts';
import { S, t } from './strings.ts';
import type { Tg } from './tg.ts';

const DATA = /^v1:([0-9a-f]{10}):(?:([0-9a-f]{14}):)?([a-z0-9_]{1,32})$/;   // the middle part: the revision a positional button was drawn for
const TOAST: Record<string, string> = { ack: 'toast_ack', done: 'toast_done', drop: 'toast_drop', snooze_1h: 'toast_snooze_1h', snooze_tomorrow: 'toast_snooze_tomorrow', snooze_3d: 'toast_snooze_3d' };

export interface CallbackOpts {
  /** false when the queue is off: buttons that need the runner say so instead of failing. Default true. */
  sessions?: boolean;
  /** confirmed sends per local day (send-on-confirm). */
  sendCap?: number;
  /** The Telegram update of this press: `enqueue` stores it with the job, so a press delivered again is recognised. */
  updateKey?: string;
}

export async function handleCallback(db: D1Database, tg: Tg, owner: number, q: { fromId: number; data: string; queryId: string; name?: string }, now: number, tz: string,
                                     sleep?: (ms: number) => Promise<void>, enqueue?: (e: ItemEvent, op?: string) => Promise<void>, opts: CallbackOpts = {}): Promise<string | null> {
  if (q.fromId !== owner) return null;  // anyone else: dropped, not even a toast
  const sessions = opts.sessions !== false;
  const answer = async (text: string) => { await tg.answerCallback(q.queryId, text).catch(() => undefined); return text; };
  const m = DATA.exec(q.data);
  if (!m) return answer(S.unknown_button);
  const [, short, rev, action] = m;
  const item = await getByShort(db, owner, short);
  if (!item) return answer(S.already_handled);
  if (opts.updateKey && await tapDone(db, opts.updateKey)) {   // Telegram delivers this press again and it has done its work: he may have taken it back or answered otherwise since
    const text = await answer(S.already_handled);
    await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  // An answer or a custom button is a position in a list the card may have replaced since. Without a revision (drawn before buttons had one) an answer proves nothing, a custom button only on a card that never changed.
  // An Undo carries the closing tap it was drawn for.
  const known = action === 'un' ? rev === undoRev(item) : rev ? rev === cardRev(item) : !/^(?:a[0-2]|c[1-3])$/.test(action) || (action[0] === 'c' && await neverChanged(db, item));
  if (!known) {
    const text = await answer(['done', 'dropped', 'expired'].includes(item.state) ? S.tap_closed : S.tap_outdated);
    await reconcile(db, tg, owner, now, tz, sleep);   // an open card gets its current text and buttons
    return text;
  }
  const who = { userId: owner, name: q.name ?? 'owner' };
  const sy = /^sy_([0-9a-f]{12}|[0-9a-f]{14})$/.exec(action);   // 12: a button from before confirm tokens, refused in tapConfirm
  if (opts.updateKey && (sy || action === 'rp' || /^c[1-3]$/.test(action)) && await eventByUpdate(db, opts.updateKey)) {   // Telegram delivers this press again and its job exists: marking the card as worked on once more would leave it waiting for a job that never comes
    const text = await answer(S.already_running);
    await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  if (action === 'send_draft' || action === 'sn' || action === 'fix_draft' || sy) {   // send on confirm: only on a card that carries a draft; not in the item's action list on purpose
    if (action === 'fix_draft') return answer(cards.fix === false ? S.not_allowed : S.fix_prompt);
    if (action !== 'sn' && (!sessions || !enqueue)) return answer(S.queue_off_send);
    // Only what is on the owner's screen in full can be sent: a mail that does not fit has no Yes, and a Yes counts only while the message shows this very question.
    const ph = phaseOf(item).s;
    const unseen = action === 'sn' || !draftOf(item) || !['new', 'shown'].includes(item.state) || ph === 'sending' || ph === 'sent' ? null
      : !sendable(item, now, tz) ? S.send_too_long : sy && ph === 'confirm' && item.rendered_hash !== renderKey(item, now) ? S.send_card_changed : null;
    if (unseen) { await answer(unseen); await reconcile(db, tg, owner, now, tz, sleep); return unseen; }
    const tap = action === 'send_draft' ? await tapSend(db, item, now) : action === 'sn' ? await tapCancel(db, item, now) : await tapConfirm(db, item, sy![1], now, tz, opts.sendCap ?? DEFAULT_SENDS_PER_DAY);
    if (tap.event && enqueue) {
      try { await enqueue({ id: now, at: now, text: `send_draft ${tap.event.row}`, quoted: '', from: { id: owner, name: who.name }, action: 'send_draft', item: about(item) }); }
      catch (e) {   // the insert may have gone through all the same: only a job that is not there is a failure; when that cannot be told either, the card stays on «Sending…» and the hourly tick decides
        console.error('queueing a send failed', e);
        const job = opts.updateKey ? await eventByUpdate(db, opts.updateKey).catch(() => undefined) : null;
        if (job === null && (await finishSend(db, tap.event.row, { state: 'failed', reason: S.queue_failed }, now, tz, { state: 'queued', updated_at: now })).ok) tap.toast = S.queue_failed;
      }
    }
    const text = await answer(tap.toast);
    if (tap.render) await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  if (action === 'rp') {   // the reply button: an open card of a configured group with no draft; the job only reads and writes text, a script makes the mail draft
    if (!canReply(item) && !(opts.updateKey && await markedBy(db, item, 'button rp', opts.updateKey))) return answer(S.not_allowed);
    if (!sessions || !enqueue) return answer(S.queue_off_reply);
    const ev = await replyDraftEvent(db, tg, item, who, now, tz, opts.updateKey);
    if (!ev) return answer(S.already_running);
    await enqueue(ev);   // a failure fails the update, here and below: Telegram delivers the press again, and markedBy lets it through
    return answer(S.writing_toast);
  }
  if (/^c[1-3]$/.test(action)) {  // a per-item custom button: its instruction becomes a queued read-and-draft job
    const c = item.custom.find(x => x.id === action);
    if (!c || !enqueue) return answer(S.not_allowed);
    const ev = await buttonEvent(db, tg, item, c, who, now, tz, opts.updateKey);
    if (!ev) return answer(S.already_running);
    await enqueue(ev);
    return answer(S.started_draft);
  }
  if (action === REVEAL) {   // the next 8 held cards appear; the note's button count follows on the reconcile
    const n = await revealHeld(db, owner, 8);
    if (!n) return answer(S.no_more);
    const text = await answer(t('shown_n', { n }));
    await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  if (action === STALE) {   // the standup's "hanging" line: the oldest folded cards come back (silent), the line's count follows on the reconcile
    const n = await unfoldStale(db, owner, 8, now);
    if (!n) return answer(S.no_more);
    const text = await answer(t('shown_n', { n }));
    await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  if (isGrammarTap(action)) {   // the button grammar
    const r = await grammarTap({ db, tg, chatId: owner, now, tz, by: `user:${owner}`, updateKey: opts.updateKey }, item, action);
    const text = await answer(r!.toast);
    if (r!.changed) await reconcile(db, tg, owner, now, tz, sleep);
    return text;
  }
  if (action === SNOOZE_MENU || action === SNOOZE_BACK) {   // keyboard only, no state change
    if (item.tg_message_id === null || !['new', 'shown'].includes(item.state)) return answer(S.already_handled);
    if (!textIsCurrent(item)) {   // the card was replaced and its edit failed: its answers would stand under the old question
      const text = await answer(S.tap_outdated);
      await reconcile(db, tg, owner, now, tz, sleep);
      return text;
    }
    await tg.editMarkup(owner, item.tg_message_id, keyboard(item, true, action === SNOOZE_MENU, 0, 0, false, { now, tz, free: await firstFreeDay(db, now, tz) })).catch(() => undefined);
    return answer(action === SNOOZE_MENU ? S.tap_how_long : S.ok);
  }
  const def = ACTIONS[action];
  if (!def || !item.actions.includes(action)) return answer(S.not_allowed);
  if (def.tier !== 'state') {   // draft and task tiers: a deployment's own handler (a deterministic script action queued like a button)
    const nth = new Map<string, number>();   // one press may queue several jobs. Each is known by what it is, not by its turn: a handler that skips the job it has already done must not have the next one taken for it
    const own = enqueue && ((e: ItemEvent, op?: string) => {
      const what = digest14(JSON.stringify([e.action, e.item?.id, e.text])), n = (nth.get(what) ?? 0) + 1;
      nth.set(what, n);
      if (e.item?.id === item.id) e = { ...e, item: { rev: cardRev(item), ...e.item } };   // the handler read this card, whatever a feed writes while it works
      return enqueue(e, op ? `op:${op}` : n > 1 ? `${what}:${n}` : what);
    });
    const toast = await cards.onAction?.({ db, tg, item, action, now, tz, owner, name: who.name, enqueue: own });
    return answer(toast ?? S.not_allowed);
  }
  const next = await applyAction(db, item, action, now, `user:${owner}`, tz, opts.updateKey);
  if (!next) { const hard = deadlineOf(item, action, now, tz); return answer(hard ? deadlineToast(hard) : S.already_handled); }
  const text = await answer(S[TOAST[action]] ?? S.toast_done);
  await reconcile(db, tg, owner, now, tz, sleep);
  return text;
}
