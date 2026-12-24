// The button grammar of a decision card. Pure: keyboards, labels and snooze targets.
// Layout: at most 2 rows, at most 3 buttons per row, the same places on every card.
//   row 1  [primary] [Later] [Not needed]    primary = the card's own verb (meta.verb, "Paid", "Done"); a closed question puts its answers (<=3) in row 1 instead
//   row 2  contextual: [More] [custom button] [one more] (open link, copy)
// "Later" swaps row 1 in place for [This evening] [Tomorrow] [Mon] / [Pick a day] [← back]; "Not needed" asks why with one more tap, skippable.
// The day picker (seven days) is the one transient exception to the two-row rule.
import type { Item } from './contract.ts';
import { cards } from './cardconfig.ts';
import { metaOf } from './roll.ts';
import { S } from './strings.ts';
import { localToInstant, parts } from './tz.ts';

export type Btn = { text: string; callback_data: string } | { text: string; url: string } | { text: string; copy_text: { text: string } };
type Style = { style?: 'danger' | 'success' | 'primary' };
export type GButton = Btn & Style;
export type Menu = boolean | 'pick' | 'drop';   // `true` = the "Later" row
export interface GrammarCtx { now?: number; tz?: string; free?: string | null; reply?: boolean }   // reply: the reply button is offered (an open Gmail/Telegram/LinkedIn card with no draft yet; render.ts canReply)   // free: the first non-protected date (YYYY-MM-DD) while today is protected

/** The card's own verb for its primary button: meta.verb, else a configured stem of meta.do, else the generic one. */
export const verbOf = (item: Item): string => { const m = metaOf(item); return m.verb ?? cards.verbByStem.find(([re]) => re.test(m.do ?? ''))?.[1] ?? S.verb_done; };

/** [callback code, label key, reason]. The label comes from `S`, so a deployment translates it. */
export const DROP_REASONS: [string, string, string][] = [['dd', 'drop_done', 'done'], ['ds', 'drop_stale', 'stale'], ['dn', 'drop_notmine', 'notmine'], ['dx', 'drop_mute', 'mute'], ['dc', 'drop_plain', 'plain']];
export const SNOOZE_CODES = ['sv', 'st', 'sm', 'sf', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];
export const EFFORT: [string, string, number][] = [['e5', 'effort_5', 5], ['e30', 'effort_30', 30], ['e60', 'effort_60', 60]];

export function dayLabel(ms: number, tz: string): string {
  const p = parts(ms, tz), d = new Date(`${p.date}T12:00:00Z`);
  return `${S.weekdays.split(',')[d.getUTCDay()]} ${p.date.slice(8, 10)}.${p.date.slice(5, 7)}`;
}
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

/** When each snooze code wakes the card (instants in the owner's zone), or null when the code does not apply now ("this evening" after 18:30). */
export function snoozeAt(code: string, now: number, tz: string, free?: string | null): number | null {
  const today = parts(now, tz);
  if (code === 'sv') return today.min < 18 * 60 + 30 ? localToInstant(today.date, '19:00', tz) : null;
  if (code === 'st') return localToInstant(addDays(today.date, 1), '08:00', tz);
  if (code === 'sf') return free ? localToInstant(free, '08:00', tz) : null;
  if (code === 'sm') { const wd = new Date(`${today.date}T12:00:00Z`).getUTCDay(); return localToInstant(addDays(today.date, ((8 - wd) % 7) || 7), '09:00', tz); }
  const n = /^d([1-7])$/.exec(code);
  return n ? localToInstant(addDays(today.date, Number(n[1])), '09:00', tz) : null;
}

// A snooze button carries the day it was drawn for (`d1_20261120`): the code alone means another day after midnight, or after the protected days change.
const DATED = /^(d[1-7]|s[fmtv])_(\d{4})(\d{2})(\d{2})$/;
const dated = (code: string, at: number, tz: string) => `${code}_${parts(at, tz).date.replaceAll('-', '')}`;
/** The snooze code and the wake-up time of a dated button; `at` is null when that morning has passed (or is no day the menu offers). Null when the action is not a dated one. */
export function datedSnooze(action: string, now: number, tz: string): { code: string; at: number | null } | null {
  const m = DATED.exec(action);
  if (!m) return null;
  const date = `${m[2]}-${m[3]}-${m[4]}`, day = Date.parse(`${date}T12:00:00Z`);
  const at = day > now - 2 * 86400e3 && day < now + 33 * 86400e3 ? localToInstant(date, ({ sv: '19:00', st: '08:00', sf: '08:00' } as Record<string, string>)[m[1]] ?? '09:00', tz) : null;
  return { code: m[1], at: at !== null && at > now ? at : null };
}

const cb = (short: string, a: string, rev?: string) => `v1:${short}:${rev ? `${rev}:` : ''}${a}`;

/** 14 hex of a text, for a button to say what it was drawn for. A mismatch detector (cyrb53), not a signature: only the owner's presses get here. */
export function digest14(text: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (const ch of text) { const c = ch.codePointAt(0)!; a = Math.imul(a ^ c, 0x9e3779b1); b = Math.imul(b ^ c, 0x5f356495); }
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) ^ Math.imul(b ^ (b >>> 13), 0xc2b2ae35);
  b = Math.imul(b ^ (b >>> 16), 0x85ebca6b) ^ Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
  return (2 ** 32 * (0x1fffff & b) + (a >>> 0)).toString(16).padStart(14, '0');
}
/** The revision a button of a card is drawn for. An answer (a0..a2) and a custom button (c1..c3) are positions in a list and refused without it; the others (Done, Later, Not needed) are accepted without it, as an older keyboard or an extension draws them: the content hash plus `meta`, which holds the question and its answers and is not in that hash.
 *  The button carries it, so a press on an older keyboard never reads the current list. `gen` tells apart two askings of the same question: after an Undo or a reopen a late press of the first one answers nothing. */
export const cardRev = (item: Item): string => digest14(`${item.hash}\n${JSON.stringify(metaOf(item))}${item.gen ? `\n${item.gen}` : ''}`);

/** The decision card's keyboard rows for one menu state. `extras` = the details button, other custom buttons, link, copy: the first three are shown. */
export function decisionRows(item: Item, menu: Menu, extras: GButton[], ctx: GrammarCtx = {}): GButton[][] {
  const rev = cardRev(item);
  const t = (text: string, a: string, style?: Style['style']): GButton => ({ text, callback_data: cb(item.short, a, rev), ...(style ? { style } : {}) });
  const now = ctx.now ?? Date.now(), tz = ctx.tz ?? 'UTC';
  if (menu === 'drop') return [DROP_REASONS.slice(0, 3).map(([c, l]) => t(S[l], c)), [...DROP_REASONS.slice(3).map(([c, l]) => t(S[l], c)), t(S.back, 'snooze_back')].slice(0, 3)];
  if (menu === 'pick') {
    const days = [1, 2, 3, 4, 5, 6, 7].map(n => { const at = snoozeAt(`d${n}`, now, tz)!; return t(dayLabel(at, tz), dated(`d${n}`, at, tz)); });
    return [days.slice(0, 3), days.slice(3, 6), [days[6], t(S.back, 'pl')]];
  }
  if (menu === true) {   // "Later" opened
    const on = (label: string, code: string) => { const at = snoozeAt(code, now, tz, ctx.free); return at === null ? [] : [t(label || dayLabel(at, tz), dated(code, at, tz))]; };
    const free = on('', 'sf'), second = free.length ? free : on(S.snooze_tomorrow, 'st');   // a protected day offers the first free day first
    return [[...on(S.snooze_evening, 'sv'), ...second, ...on(S.snooze_monday, 'sm')].slice(0, 3), [t(S.snooze_pick, 'pk'), t(S.back, 'snooze_back')]];
  }
  const answers = metaOf(item).answers;
  const hot = item.urgency === 'now' ? 'danger' : item.urgency === 'today' ? 'primary' : 'success';
  const later = t(S.later_btn, 'snooze_menu'), drop = t(S.not_needed, 'dm');
  if (answers?.length) return [answers.map((a, i) => t(a.label, `a${i}`, i === 0 ? hot : undefined)), [later, drop, ...extras.slice(0, 1)]];
  if (ctx.reply) {   // the answer button. Primary when the card's action is an answer (the done verb moves to row 2), otherwise first in row 2.
    const rp = t(S.reply_btn, 'rp', hot);
    if (cards.answerDo?.test(metaOf(item).do ?? '')) return [[rp, later, drop], [t(verbOf(item), 'done'), ...extras.slice(0, 2)]];
    return [[t(verbOf(item), 'done', hot), later, drop], [rp, ...extras.slice(0, 2)]];
  }
  return [[t(verbOf(item), 'done', hot), later, drop], extras.slice(0, 3)].filter(r => r.length);
}

/** Which closing tap an Undo belongs to: each sets its own `ui_undo`, so an Undo delivered late never takes back the tap after it. */
export const undoRev = (item: Item): string => digest14(`undo ${item.gen ?? 0} ${(item.payload as { ui_undo?: number } | null)?.ui_undo ?? ''}`);
/** The collapsed line's buttons: undo for a minute, and for a card whose cost was unknown the effort question for two (stored for the mirror). */
export function afterRows(item: Item, now: number): GButton[][] {
  const p = (item.payload ?? {}) as { ui_undo?: number; ui_effort?: number; effort?: number };
  const rows: GButton[][] = [];
  if (p.ui_undo && p.ui_undo > now) rows.push([{ text: S.undo_btn, callback_data: cb(item.short, 'un', undoRev(item)) }]);
  if (p.ui_effort && p.ui_effort > now && !p.effort) rows.push(EFFORT.map(([c, l]) => ({ text: S[l], callback_data: cb(item.short, c) })));
  return rows;
}
export const afterKey = (item: Item, now: number) => { const p = (item.payload ?? {}) as { ui_undo?: number; ui_effort?: number; effort?: number }; return `c${p.ui_undo && p.ui_undo > now ? 'u' : ''}${p.ui_effort && p.ui_effort > now && !p.effort ? 'e' : ''}${p.effort ?? ''}`; };
export const costUnknown = (item: Item) => !!cards.costUnknown?.test(metaOf(item).cost ?? '');
