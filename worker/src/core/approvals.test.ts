// What a press may act on: the card as it was shown. Every callback format that is or was in a live chat is pressed here.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { itemsRoute } from './api.ts';
import { handleCallback } from './callbacks.ts';
import { resetCards } from './cardconfig.ts';
import type { Env } from './env.ts';
import type { ItemEvent } from './replies.ts';
import { getItem, itemLog } from './store.ts';
import { fakeTg, makeDb, noSleep, type Call } from './testkit.ts';

const OWNER = 111, TZ = 'UTC', T0 = Date.UTC(2026, 10, 19, 9, 0), MIN = 60e3;
afterEach(() => resetCards());

type Key = { text: string; callback_data?: string };
const keys = (c?: Call) => (((c?.markup as any)?.inline_keyboard ?? []) as Key[][]).flat();
async function setup() {
  const db = makeDb(), tg = fakeTg(), events: ItemEvent[] = [], env = { CHAT_ID: String(OWNER), DB: db } as unknown as Env;
  const post = async (body: unknown, now = T0) => (await itemsRoute(new Request('https://x/items', { method: 'POST', body: JSON.stringify(body) }), new URL('https://x/items'), env, tg, TZ, now, noSleep))!.json() as Promise<any>;
  const press = (data: string, now = T0 + MIN) => handleCallback(db, tg, OWNER, { fromId: OWNER, data, queryId: 'q' }, now, TZ, noSleep, async e => { events.push(e); });
  const shown = () => keys(tg.calls.filter(c => c.markup && c.op !== 'answer').at(-1));   // the keyboard the owner sees now
  const button = (label: string | RegExp) => { const b = shown().find(k => (typeof label === 'string' ? k.text === label : label.test(k.text))); assert.ok(b?.callback_data, `no button ${label}: ${shown().map(k => k.text).join('|')}`); assert.ok(b.callback_data.length <= 64); return b.callback_data; };
  const get = async (id: string) => (await getItem(db, OWNER, id))!;
  return { db, tg, env, events, post, press, shown, button, get };
}
const YES = { label: 'Yes', value: 'yes' }, NO = { label: 'No', value: 'no' };
const ask = (answers: unknown, title = 'Renew the domain?') => ({ id: 'q:1', title, payload: { meta: { do: 'Decide', answers } } });

test('a button of an earlier keyboard never records the answer that took its place; the current one works', async () => {
  const { post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  const oldYes = button('Yes');
  await post(ask([NO, YES]));   // same content hash: only meta changed
  assert.match(String(await press(oldYes)), /out of date/);
  assert.equal((await get('q:1')).state, 'shown');
  assert.equal(await press(button('Yes')), 'Yes');
  assert.equal(((await get('q:1')).payload as any).answer, 'yes');
  assert.match(String(await press(oldYes)), /already closed/);
});

test('the same answers under another question are another question', async () => {
  const { post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  const old = button('Yes');
  await post(ask([YES, NO], 'Delete the domain?'));
  assert.match(String(await press(old)), /out of date/);
  assert.equal((await get('q:1')).state, 'shown');
});

test('format before revisions, v1:<short>:a0: refused, and the card gets buttons that work', async () => {
  const { db, tg, post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  const it = await get('q:1');
  await db.prepare('UPDATE items SET rendered_hash = ? WHERE id = ?').bind(`${it.hash}:0`, it.id).run();   // as the previous version left it
  const edits = tg.calls.filter(c => c.op === 'edit').length;
  for (const a of ['a0', 'a1', 'a2']) assert.match(String(await press(`v1:${it.short}:${a}`)), /out of date/);
  assert.equal((await get('q:1')).state, 'shown');
  assert.equal(tg.calls.filter(c => c.op === 'edit').length, edits + 1, 'the live message is re-edited once');
  assert.equal(await press(button('No')), 'No');
});

test('the settlement itself checks the question: a swap between the read and the write records nothing', async () => {
  const { db, post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  const yes = button('Yes'), batch = db.batch.bind(db);
  let raced = false;
  db.batch = (async (l: never[]) => {
    if (!raced) { raced = true; const p = (await get('q:1')).payload as any; p.meta.answers.reverse(); await db.prepare("UPDATE items SET payload = ? WHERE id = 'q:1'").bind(JSON.stringify(p)).run(); }
    return batch(l);
  }) as never;
  assert.match(String(await press(yes)), /out of date/);
  assert.equal((await get('q:1')).state, 'shown');
  assert.ok(!(await itemLog(db, OWNER, 'q:1')).some(l => String(l.note).startsWith('answer:')));
});

test('a custom button runs the instruction it was drawn with or nothing; without a revision only on a card that never changed', async () => {
  const { events, post, press, button, get } = await setup();
  const card = (...labels: string[]) => ({ id: 'mail:1', title: 'Offer', custom_actions: labels.map(label => ({ label, instruction: `${label} it` })) });
  await post(card('Accept', 'Decline'));
  const accept = button('Accept'), short = (await get('mail:1')).short;
  await post(card('Decline', 'Accept'));
  for (const old of [accept, `v1:${short}:c1`]) assert.match(String(await press(old)), /out of date/);
  assert.equal(events.length, 0);
  assert.equal(await press(button('Accept')), 'started');
  assert.match(events[0].text, /^Accept it/);

  await post({ ...card('Look up'), id: 'mail:2' });
  assert.equal(await press(`v1:${(await get('mail:2')).short}:c1`), 'started');
  assert.match(events[1].text, /^Look up it/);
});
