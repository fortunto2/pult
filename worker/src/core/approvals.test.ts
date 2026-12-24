// What a press may act on: the card as it was shown. Every callback format that is or was in a live chat is pressed here.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { itemsRoute } from './api.ts';
import { handleCallback } from './callbacks.ts';
import { resetCards } from './cardconfig.ts';
import { draftRoute } from './drafts-api.ts';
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

const mailCard = { id: 'gmail:1', title: 'Reply to the vendor', body: 'They asked for a date.' };
const mail = (over: Record<string, unknown> = {}) => ({ account: 'work', id: 'r-1', to: 'Ann <ann@example.com>', cc: '', subject: 'Re: date', body: 'Friday works.', more: 0, attachments: [] as string[], hash: 'a'.repeat(64), ...over });
type Rig = Awaited<ReturnType<typeof setup>>;
const route = async ({ env, tg }: Rig, method: string, path: string, body?: unknown, now = T0) => {
  const r = (await draftRoute(new Request(`https://x${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), new URL(`https://x${path}`), env, tg, TZ, now, noSleep))!;
  return { status: r.status, body: await r.json() as any };
};
const attach = (r: Rig, id: string, d: unknown, now = T0) => route(r, 'POST', `/items/${encodeURIComponent(id)}/draft`, d, now);
const lastText = (r: Rig) => { const c = r.tg.calls.filter(x => x.op === 'edit' || x.op === 'send').at(-1)!; return (c.pm ?? c.plain!.slice(0, 4000)); };   // what tg.ts lets through

test('a long card gives way to the mail: the confirm question shows the draft to its last line and attachment', async () => {
  const r = await setup();
  await r.post({ ...mailCard, body: 'b'.repeat(3000) });
  await attach(r, 'gmail:1', mail({ body: `${'m'.repeat(3400)} THE END`, attachments: ['contract.pdf'] }));
  assert.match(lastText(r), /card text hidden/);
  await r.press(r.button('✉️ Send'));
  assert.match(lastText(r), /THE END[^]*contract\.pdf[^]*Really send to Ann/);
  assert.equal(await r.press(r.button(/^Yes, send/)), 'sending');
});

test('a mail that cannot be shown whole has no Send, and a Send or a Yes from an earlier keyboard is refused', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail({ body: 'm'.repeat(3600), attachments: Array.from({ length: 10 }, (_, i) => `${'f'.repeat(100)}${i}.pdf`) }));
  assert.deepEqual(r.shown().map(k => k.text).slice(0, 2), ['✏️ Fix', 'Not needed']);
  assert.match(lastText(r), /^⚠️ the draft does not fit/);
  const { short } = await r.get('gmail:1');
  assert.match(String(await r.press(`v1:${short}:send_draft`)), /does not fit/);
  await r.db.prepare("UPDATE items SET payload = json_set(payload, '$.draft_state', json('{\"s\":\"confirm\",\"at\":' || ? || '}'))").bind(T0).run();   // asked by the previous version
  assert.match(String(await r.press(`v1:${short}:sy_${'a'.repeat(12)}`)), /does not fit/);
  assert.equal(r.events.length, 0);
});

test('a Yes counts only while the message shows this question: an edit that failed, or one the previous version made, is shown again first', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await r.press(r.button('✉️ Send'));
  const yes = r.button(/^Yes, send/);
  await r.db.prepare("UPDATE items SET rendered_hash = 'what an earlier render left'").run();
  assert.match(String(await r.press(yes)), /the card changed/);
  assert.equal(r.events.length, 0);
  assert.equal(await r.press(yes), 'sending', 'v1:<short>:sy_<hash12> itself is unchanged');
  assert.equal(r.events.length, 1);
});

const confirm = async (r: Rig, now = T0 + MIN) => { await r.press(r.button('✉️ Send'), now); return r.press(r.button(/^Yes, send/), now); };
const queued = (r: Rig) => Number(r.events.at(-1)!.text.split(' ')[1]);
const done = (r: Rig, row: number, body: unknown, now = T0 + 2 * MIN) => route(r, 'POST', `/owner/draft-send/${row}/done`, body, now);

test('two accounts with the same provider draft id and content have two sends; a retry of one never touches the other', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  const a = queued(r);
  await done(r, a, { state: 'failed', reason: 'no network' });
  await r.post({ ...mailCard, id: 'gmail:2' });
  await attach(r, 'gmail:2', mail({ account: 'home' }));
  assert.equal(await confirm(r), 'sending');
  const b = queued(r), row = async (id: number) => (await route(r, 'GET', `/owner/draft-send/${id}`)).body;
  assert.notEqual(b, a);
  assert.deepEqual([(await row(a)).state, (await row(a)).account, (await row(b)).state, (await row(b)).account, (await row(b)).item_id, (await row(b)).draft_id], ['failed', 'work', 'queued', 'home', 'gmail:2', 'r-1']);
  await done(r, b, { state: 'failed', reason: 'no network' });
  await confirm(r);
  assert.equal(queued(r), b, 'the retry finds its own row again');
  await done(r, b, { state: 'sent' });
  assert.deepEqual([(await r.get('gmail:1')).state, (await r.get('gmail:2')).state], ['shown', 'done']);
});

test('the same draft confirmed from another card is one send, and its result closes the card it was confirmed on; a row from before the update is found', async () => {
  const r = await setup(), d = mail();
  await r.post({ ...mailCard, id: 'gmail:old' });
  const old = Number((await r.db.prepare("INSERT INTO draft_sends (user_id, item_id, account, draft_id, hash, to_addr, state, created_at, updated_at) VALUES (?, 'gmail:old', 'work', 'r-1', ?, 'Ann', 'failed', 1, 1)").bind(OWNER, d.hash).run()).meta.last_row_id);
  await r.post(mailCard);
  await attach(r, 'gmail:1', d);
  await confirm(r);
  assert.equal(queued(r), old);
  await done(r, old, { state: 'sent' });
  assert.deepEqual([(await r.get('gmail:old')).state, (await r.get('gmail:1')).state], ['shown', 'done']);
});
