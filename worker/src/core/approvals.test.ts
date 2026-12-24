// What a press may act on: the card as it was shown. Every callback format that is or was in a live chat is pressed here.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { itemsRoute } from './api.ts';
import { handleCallback } from './callbacks.ts';
import { resetCards } from './cardconfig.ts';
import { draftRoute } from './drafts-api.ts';
import type { Env } from './env.ts';
import { hourly } from './hourly.ts';
import { CORE_MIGRATIONS, migrate } from './migrations.ts';
import type { ItemEvent } from './replies.ts';
import { setProtected } from './protected.ts';
import { attachDraft, attachReply, expireStaleSends } from './drafts.ts';
import { reconcile } from './reconcile.ts';
import { enqueue, pull } from './queue.ts';
import { getItem, itemLog, recentTaps, setDetail } from './store.ts';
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

test('Back never puts the answers of a new question under the old text: the whole message is shown again first', async () => {
  const { tg, post, press, button, get } = await setup(), ops = () => tg.calls.filter(c => c.op !== 'answer');
  await post(ask([YES, NO]));
  await press(button('⏰ Later'));
  await press(button('← Back'));
  assert.equal(ops().at(-1)!.op, 'markup', 'the text is current: the keyboard alone comes back');
  await press(button('⏰ Later'));
  tg.failNext('Bad Gateway');
  await post(ask([YES, NO], 'Delete the domain?'));
  const back = button('← Back'), before = ops().length;
  tg.failNext('Bad Gateway');
  assert.match(String(await press(back)), /out of date/);
  assert.equal(ops().length, before, 'Telegram still shows the old question, so no answers either');
  assert.match(String(await press(back)), /out of date/);
  assert.deepEqual(ops().slice(before).map(c => [c.op, /Delete the domain/.test(c.pm!)]), [['edit', true]]);
  assert.equal(await press(button('Yes')), 'Yes');
  assert.equal(((await get('q:1')).payload as any).answer, 'yes');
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

/** `then` happens right after the next read of a card by its id and before the reader's write. */
const afterRead = (db: D1Database, then: () => Promise<unknown>) => {
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql !== 'SELECT * FROM items WHERE user_id = ? AND id = ?') return prepare(sql);
    db.prepare = prepare;
    return { bind: (...a: unknown[]) => ({ first: async () => { const row = await prepare(sql).bind(...a).first(); await then(); return row; } }) };
  }) as never;
};
test('a job that read the question before it was answered never puts its new question under that answer', async () => {
  const run = async (next: unknown) => {
    const { db, post, press, button, get } = await setup();
    await post(ask([YES, NO]));
    const yes = button('Yes');
    afterRead(db, () => press(yes));
    const result = (await post(next, T0 + 2 * MIN)).result, it = await get('q:1');
    assert.ok((await itemLog(db, OWNER, 'q:1')).some(l => l.note === 'answer:yes'), 'the answer was given');
    return { result, state: it.state, title: it.title, payload: it.payload as any };
  };
  const other = await run(ask([YES, NO], 'Delete the domain?'));
  assert.deepEqual([other.result, other.state, other.title, other.payload.answer], ['reopen', 'shown', 'Delete the domain?', undefined], 'the new question is asked');
  const same = await run(ask([NO, YES]));   // the same content hash: only meta changed
  assert.deepEqual([same.result, same.state, same.payload.answer, same.payload.meta.answers], ['touch', 'done', 'yes', [YES, NO]], 'the answer stays with its own question');
});

test('an answer taken back with Undo is no answer: not on the card, not among the recent taps', async () => {
  const { db, post, press, button, get } = await setup(), taps = async () => (await recentTaps(db, OWNER, 0)).map(x => x.note);
  await post(ask([YES, NO]));
  await press(button('Yes'));
  assert.deepEqual(await taps(), ['answer:yes']);
  await press(button(/Undo/));
  const p = (await get('q:1')).payload as any;
  assert.deepEqual([(await get('q:1')).state, p.answer, p.answer_label], ['shown', undefined, undefined]);
  assert.deepEqual(await taps(), []);
  await press(button('No'));
  assert.equal(((await get('q:1')).payload as any).answer, 'no');
  assert.deepEqual(await taps(), ['answer:no']);
  await press(button(/Undo/));
  await press(`v1:${(await get('q:1')).short}:dx`);   // each undo takes back one tap, a later one stands
  assert.deepEqual(await taps(), ['drop:mute']);
});

test('a draft attached while a job re-posts the card is not lost', async () => {
  const r = await setup();
  await r.post(mailCard);
  afterRead(r.db, () => attach(r, 'gmail:1', mail()));
  assert.equal((await r.post({ ...mailCard, body: 'They asked twice.' }, T0 + MIN)).result, 'update');
  const it = await r.get('gmail:1');
  assert.deepEqual([it.body, (it.payload as any).draft.id], ['They asked twice.', 'r-1']);
  assert.equal((await itemLog(r.db, OWNER, 'gmail:1')).filter(l => l.note === 'content changed').length, 1, 'the write that lost is not in the history');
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
  assert.equal(await r.press(yes), 'sending', 'the same question, and now it is on the screen');
  assert.equal(r.events.length, 1);
});

test('a Yes from an earlier question sends nothing, also when the mail now on the card has the same content', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await r.press(r.button('✉️ Send'));
  const first = r.button(/^Yes, send/);
  for (const [n, over] of [{ account: 'home' }, { id: 'r-2' }].entries()) {
    const at = T0 + (3 + n) * MIN;
    await attach(r, 'gmail:1', mail(over), at);
    await r.press(r.button('✉️ Send'), at);
    assert.match(String(await r.press(first, at)), /out of date/, JSON.stringify(over));
  }
  const second = r.button(/^Yes, send/);   // the same draft, asked twice
  await r.press(r.button('Cancel'), T0 + 5 * MIN);
  await r.press(r.button('✉️ Send'), T0 + 6 * MIN);
  assert.match(String(await r.press(second, T0 + 6 * MIN)), /out of date/);
  assert.equal(r.events.length, 0);
  assert.equal((await r.db.prepare('SELECT COUNT(*) AS n FROM draft_sends').first<{ n: number }>())!.n, 0);
  assert.equal(await r.press(r.button(/^Yes, send/), T0 + 6 * MIN), 'sending');
  assert.equal(r.events.length, 1);
});

test('format before tokens, v1:<short>:sy_<hash12>: never sends, and an open question gets a Yes that works', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await r.press(r.button('✉️ Send'));
  const it = await r.get('gmail:1'), old = `v1:${it.short}:sy_${'a'.repeat(12)}`;
  await r.db.prepare('UPDATE items SET rendered_hash = ?').bind(it.rendered_hash!.replace(/:y[0-9a-f]{14}$/, '')).run();   // as the previous version left it
  const edits = r.tg.calls.filter(c => c.op === 'edit').length;
  assert.match(String(await r.press(old)), /the card changed/);
  assert.equal(r.tg.calls.filter(c => c.op === 'edit').length, edits + 1, 'the live message gets the new button');
  assert.match(String(await r.press(old)), /out of date/);
  assert.equal(r.events.length, 0);
  assert.equal(await r.press(r.button(/^Yes, send/)), 'sending');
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
  assert.equal((await row(b)).state, 'failed');
  const jobs = r.events.length;
  assert.equal(await confirm(r), 'sending');
  assert.equal(r.events.length, jobs + 1, 'the retry is a job of its own');
  assert.deepEqual([queued(r), (await row(b)).state], [b, 'queued'], 'and finds its own row again');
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

test('a send that ends after the card got another draft leaves that draft open, says the first one went out, and keeps its own task', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail({ task: { ref: 'dates#1', ball: 'ann' } }));
  await confirm(r);
  const a = queued(r);
  await attach(r, 'gmail:1', mail({ id: 'r-2', to: 'Bob <bob@example.com>', hash: 'b'.repeat(64), task: { ref: 'other', ball: 'bob' } }), T0 + MIN);
  await r.press(r.button('✉️ Send'), T0 + 2 * MIN);
  assert.deepEqual((await route(r, 'GET', `/owner/draft-send/${a}`)).body.task, { ref: 'dates#1', ball: 'ann' });
  await done(r, a, { state: 'sent' }, T0 + 3 * MIN);
  const it = await r.get('gmail:1');
  assert.equal(it.state, 'shown');
  assert.equal((it.payload as any).draft_state.s, 'ready', 'the open question about the second mail is asked again');
  assert.match(lastText(r), /bob@example\.com[^]*already sent at 09:03 to Ann/);
  assert.equal(await confirm(r, T0 + 4 * MIN), 'sending');
  await done(r, queued(r), { state: 'sent' }, T0 + 5 * MIN);
  assert.equal((await r.get('gmail:1')).state, 'done');
});

for (const [how, recover] of [
  ['the runner reports it again', (r: Rig, row: number, now: number) => done(r, row, { state: 'failed', reason: 'reported twice' }, now)],
  ['the hourly tick finds it', (r: Rig, _row: number, now: number) => hourly(r.env, r.tg, TZ, now)],
] as const) test(`a mail that went out, recorded by a worker that stopped before closing the card: ${how}`, async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  const row = queued(r), batch = r.db.batch;
  r.db.batch = (async () => { throw new Error('D1 is busy'); }) as never;
  await assert.rejects(done(r, row, { state: 'sent' }));   // at 09:02
  r.db.batch = batch;
  assert.deepEqual([(await r.get('gmail:1')).state, r.shown()], ['shown', []], 'a card with no buttons');
  await recover(r, row, T0 + 40 * MIN);
  const it = await r.get('gmail:1'), log = await itemLog(r.db, OWNER, 'gmail:1');
  assert.deepEqual([it.state, (it.payload as any).draft_state.s], ['done', 'sent']);
  assert.match(lastText(r), /Sent 09:02 → Ann/, 'the time it went out');
  assert.equal(log.filter(l => String(l.note).startsWith('sent ')).length, 1);
  assert.equal((await route(r, 'GET', `/owner/draft-send/${row}`)).body.state, 'sent');
  await recover(r, row, T0 + 50 * MIN);
  assert.equal((await itemLog(r.db, OWNER, 'gmail:1')).length, log.length, 'a card that is closed is left alone');
});

test('a draft attached between the read and the write of a finished send is not closed with it', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  const batch = r.db.batch.bind(r.db);
  r.db.batch = (async (l: never[]) => { r.db.batch = batch as never; await attach(r, 'gmail:1', mail({ id: 'r-2', hash: 'b'.repeat(64) }), T0 + 2 * MIN); return batch(l); }) as never;
  await done(r, queued(r), { state: 'sent' });
  assert.deepEqual([(await r.get('gmail:1')).state, ((await r.get('gmail:1')).payload as any).draft.id], ['shown', 'r-2']);
});

test('a refusal still reaches a card whose draft the runner has just refreshed, and never one that moved on to another mail', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  await attach(r, 'gmail:1', mail({ body: 'Monday works.', hash: 'c'.repeat(64) }), T0 + 2 * MIN);   // how the runner reports a draft that changed after the confirm
  await done(r, queued(r), { state: 'refused', reason: 'the draft changed' });
  assert.match(lastText(r), /Monday works[^]*Refused: the draft changed/);
  await confirm(r, T0 + 3 * MIN);
  await attach(r, 'gmail:1', mail({ id: 'r-2', hash: 'b'.repeat(64) }), T0 + 4 * MIN);
  await done(r, queued(r), { state: 'failed', reason: 'no network' }, T0 + 5 * MIN);
  assert.equal(((await r.get('gmail:1')).payload as any).draft_state.s, 'ready');
});

test('core:0005 on a database with sends: rows and ids stay, and one queued before it still closes its own card, with the task from the card', async () => {
  const r = await setup();
  await r.db.exec('ALTER TABLE draft_sends DROP COLUMN task');
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail({ task: { ref: 'dates', ball: 'ann' } }));
  const id = Number((await r.db.prepare("INSERT INTO draft_sends (user_id, item_id, account, draft_id, hash, to_addr, state, created_at, updated_at) VALUES (?, 'gmail:1', 'work', 'r-1', ?, 'Ann', 'sending', 1, 1)").bind(OWNER, 'a'.repeat(64)).run()).meta.last_row_id);
  await r.db.exec("CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL); INSERT INTO _migrations SELECT 'core:0001_init', 1 UNION SELECT 'core:0002_cards', 1 UNION SELECT 'core:0003_lease_columns', 1 UNION SELECT 'core:0004_item_msgs', 1");
  assert.deepEqual(await migrate(r.db, CORE_MIGRATIONS.slice(0, 5)), ['core:0005_send_task']);
  assert.deepEqual((await route(r, 'GET', `/owner/draft-send/${id}`)).body.task, { ref: 'dates', ball: 'ann' });
  await done(r, id, { state: 'sent' });
  assert.equal((await r.get('gmail:1')).state, 'done');
});

test('format v1:<short>:snooze_tomorrow, on /open and on old cards: refused past the deadline with the date, accepted before it', async () => {
  const r = await setup();
  const bill = (id: string, hard_due: string) => ({ id, title: 'Pay the invoice', payload: { meta: { hard_due } } });
  await r.post(bill('bill:1', '2026-11-19'));
  await r.post(bill('bill:2', '2026-11-20'));
  assert.match(String(await r.press(`v1:${(await r.get('bill:1')).short}:snooze_tomorrow`)), /Deadline 19\.11/);
  assert.equal((await r.get('bill:1')).state, 'shown');
  assert.equal(await r.press(`v1:${(await r.get('bill:2')).short}:snooze_tomorrow`), 'back tomorrow');
  assert.equal((await r.get('bill:2')).snooze_until, Date.UTC(2026, 10, 20, 8, 0));
});

const LATE = Date.UTC(2026, 10, 19, 23, 59);   // a Thursday
test('a day button pressed after midnight snoozes until the day it shows; a day whose morning has passed offers the menu again', async () => {
  const r = await setup();
  await r.post(mailCard);
  const { short } = await r.get('gmail:1');
  await r.press(`v1:${short}:pk`, LATE);
  const fri = r.button('Fri 20.11');
  assert.equal(await r.press(fri, Date.UTC(2026, 10, 20, 9, 1)), 'that time has passed');
  assert.ok(r.button('Sat 21.11') && !r.shown().some(k => k.text === 'Fri 20.11'));
  assert.equal((await r.get('gmail:1')).state, 'shown');
  assert.equal(await r.press(fri, LATE + 2 * MIN), 'snoozed');
  assert.equal((await r.get('gmail:1')).snooze_until, Date.UTC(2026, 10, 20, 9, 0));
  assert.ok((await itemLog(r.db, OWNER, 'gmail:1')).some(l => l.note === 'snooze:d1'), 'the log keeps the code its readers know');
});

test('the first free day and Monday keep their date when the calendar or the week moves on', async () => {
  const r = await setup();
  await setProtected(r.db, { '2026-11-19': 'trip', '2026-11-20': 'trip' }, T0);
  await r.post(mailCard);
  const { short } = await r.get('gmail:1');
  await r.press(`v1:${short}:pl`, T0);
  const free = r.button('Sat 21.11');
  await setProtected(r.db, { '2026-11-19': 'trip' }, T0);   // a refresh: the 20th is free now
  assert.equal(await r.press(free, T0 + MIN), 'snoozed');
  assert.equal((await r.get('gmail:1')).snooze_until, Date.UTC(2026, 10, 21, 8, 0));

  await r.post({ ...mailCard, id: 'gmail:2' });
  const two = (await r.get('gmail:2')).short, SUN = Date.UTC(2026, 10, 22, 23, 59);
  await r.press(`v1:${two}:pl`, SUN);
  assert.equal(await r.press(r.button('Mon'), SUN + 2 * MIN), 'snoozed');
  assert.equal((await r.get('gmail:2')).snooze_until, Date.UTC(2026, 10, 23, 9, 0));
});

test('formats before dates: a bare day code is refused and the menu opens with dates; st, sm and sv, which name no date, still work', async () => {
  const r = await setup();
  await r.post(mailCard);
  const { short } = await r.get('gmail:1');
  for (const a of ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'sf']) {
    assert.match(String(await r.press(`v1:${short}:${a}`)), /out of date/, a);
    assert.equal((await r.get('gmail:1')).state, 'shown', a);
  }
  await r.press(`v1:${short}:d1`);
  assert.match(r.button('Fri 20.11'), /:d1_20261120$/);
  for (const [a, until] of [['st', Date.UTC(2026, 10, 20, 8, 0)], ['sm', Date.UTC(2026, 10, 23, 9, 0)], ['sv', Date.UTC(2026, 10, 19, 19, 0)]] as const) {
    await r.post({ ...mailCard, id: `gmail:${a}` });
    assert.equal(await r.press(`v1:${(await r.get(`gmail:${a}`)).short}:${a}`), 'snoozed', a);
    assert.equal((await r.get(`gmail:${a}`)).snooze_until, until, a);
  }
});

const SUNDAY = Date.UTC(2026, 10, 22, 23, 59);
test('formats before dates, across midnight: sm, st and sv drawn on another day are refused and the menu opens with days that work', async () => {
  const r = await setup();
  for (const a of ['sm', 'st', 'sv']) {
    await r.post({ ...mailCard, id: `gmail:${a}` }, SUNDAY);
    const { short } = await r.get(`gmail:${a}`);
    assert.match(String(await r.press(`v1:${short}:${a}`, SUNDAY + 2 * MIN)), /out of date/, a);
    assert.equal((await r.get(`gmail:${a}`)).state, 'shown', a);
    assert.match(r.button('Mon'), /:sm_20261130$/);
    assert.match(r.button('Tomorrow'), /:st_20261124$/);
    assert.match(r.button('This evening'), /:sv_20261123$/);
  }
  assert.equal(await r.press(r.button('Tomorrow'), SUNDAY + 3 * MIN), 'snoozed');
  assert.equal((await r.get('gmail:sv')).snooze_until, Date.UTC(2026, 10, 24, 8, 0));
});

test('an old sm on a card of the same week still means the same Monday; a reopened card counts from its first life', async () => {
  const r = await setup(), FRI = T0 + 24 * 60 * MIN, MON = Date.UTC(2026, 10, 23, 0, 1);
  await r.post(mailCard);
  const { short } = await r.get('gmail:1');
  assert.equal(await r.press(`v1:${short}:sm`, FRI), 'snoozed');
  assert.equal((await r.get('gmail:1')).snooze_until, Date.UTC(2026, 10, 23, 9, 0));
  await r.post({ ...mailCard, id: 'gmail:2' });
  await r.press(`v1:${(await r.get('gmail:2')).short}:done`);
  await r.post({ ...mailCard, id: 'gmail:2', body: 'They asked again.' }, MON);
  assert.match(String(await r.press(`v1:${(await r.get('gmail:2')).short}:sm`, MON + MIN)), /out of date/);
  assert.equal((await r.get('gmail:2')).state, 'shown');
});

test('«Tomorrow» and «This evening» hold only on the day they were drawn', async () => {
  const r = await setup(), noon = Date.UTC(2026, 10, 19, 12, 0);
  await r.post(mailCard);
  const { short } = await r.get('gmail:1');
  await r.press(`v1:${short}:pl`, noon);
  const evening = r.button('This evening');
  assert.match(String(await r.press(r.button('Tomorrow'), LATE + 2 * MIN)), /out of date/);
  assert.equal(await r.press(evening, LATE + 2 * MIN), 'that time has passed');
  assert.equal((await r.get('gmail:1')).state, 'shown');
  await r.press(`v1:${short}:pl`, noon);
  assert.equal(await r.press(r.button('This evening'), noon + MIN), 'snoozed');
  assert.equal((await r.get('gmail:1')).snooze_until, Date.UTC(2026, 10, 19, 19, 0));
});

test('a custom button without a revision from the first life of a reopened card never runs what the new life put in its place', async () => {
  const r = await setup();
  const card = (label: string) => ({ id: 'mail:1', title: 'Offer', custom_actions: [{ label, instruction: `${label} it` }] });
  await r.post(card('Accept'));
  const old = `v1:${(await r.get('mail:1')).short}:c1`;
  await r.press(`v1:${(await r.get('mail:1')).short}:done`);
  await r.post(card('Decline'), T0 + 2 * MIN);
  assert.equal((await r.get('mail:1')).state, 'shown');
  assert.ok(!(await itemLog(r.db, OWNER, 'mail:1')).some(l => l.note === 'content changed'), 'the log knows the change only as a reopen');
  assert.match(String(await r.press(old, T0 + 3 * MIN)), /out of date/);
  assert.equal(r.events.length, 0);
  assert.equal(await r.press(r.button('Decline'), T0 + 3 * MIN), 'started');
});

// Another mail differs by its account, its provider id or its content: each alone must stop a write about the first one.
const OTHERS: [string, Record<string, unknown>][] = [['account', { account: 'home' }], ['id', { id: 'r-2' }], ['hash', { hash: 'b'.repeat(64), body: 'Monday works.' }]];
/** The next batch (the phase write) is preceded by the runner attaching `over` to the card. */
const swapBeforeWrite = (r: Rig, over: Record<string, unknown>, now = T0 + 2 * MIN) => {
  const batch = r.db.batch.bind(r.db);
  r.db.batch = (async (l: never[]) => { r.db.batch = batch as never; await attach(r, 'gmail:1', mail(over), now); return batch(l); }) as never;
};
const sends = async (r: Rig) => (await r.db.prepare('SELECT id, state, item_id FROM draft_sends ORDER BY id').all<{ id: number; state: string; item_id: string }>()).results;
const carried = async (r: Rig) => { const p = (await r.get('gmail:1')).payload as any; return { draft: p.draft, s: p.draft_state.s, note: p.draft_state.note }; };

for (const [what, over] of OTHERS) test(`a draft with another ${what}, attached between the read and the write, keeps its own phase on every tap`, async () => {
  const start = async (asked: boolean) => { const r = await setup(); await r.post(mailCard); await attach(r, 'gmail:1', mail()); if (asked) await r.press(r.button('✉️ Send')); return r; };
  const send = await start(false), sendBtn = send.button('✉️ Send');
  swapBeforeWrite(send, over);
  await send.press(sendBtn);
  assert.deepEqual(await carried(send), { draft: mail(over), s: 'ready', note: undefined }, 'Send');

  const cancel = await start(true), no = `v1:${(await cancel.get('gmail:1')).short}:sn`;
  swapBeforeWrite(cancel, over);
  await cancel.press(no);
  assert.deepEqual(await carried(cancel), { draft: mail(over), s: 'ready', note: undefined }, 'Cancel');

  const yes = await start(true), yesBtn = yes.button(/^Yes, send/);
  swapBeforeWrite(yes, over);
  await yes.press(yesBtn);
  assert.deepEqual(await carried(yes), { draft: mail(over), s: 'ready', note: undefined }, 'Yes');
  assert.equal(yes.events.length, 0, 'the question he answered was gone by then: nothing is sent');
  assert.equal((await sends(yes)).length, 0);
});

for (const [what, over] of OTHERS) test(`a verdict never writes the first mail back over a draft with another ${what}`, async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  swapBeforeWrite(r, over);
  await done(r, queued(r), { state: 'refused', reason: 'a Bcc' });
  const now = await carried(r);
  assert.deepEqual(now.draft, mail(over));
  assert.deepEqual([now.s, now.note], what === 'hash' ? ['refused', 'a Bcc'] : ['ready', undefined], 'only a later version of the same mail hears the verdict');
});

test('the note about an earlier mail lands on the draft the card carries at the write', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail());
  await confirm(r);
  await attach(r, 'gmail:1', mail({ id: 'r-2' }), T0 + 2 * MIN);
  swapBeforeWrite(r, { id: 'r-3' });
  await done(r, queued(r), { state: 'sent' });
  const now = await carried(r);
  assert.deepEqual([now.draft.id, now.s], ['r-3', 'ready']);
  assert.match(now.note, /already sent/);
});

/** Runs `first` right before the next batch is written: the write that follows was decided on what was there before. */
const before = (r: { db: D1Database }, first: () => Promise<unknown>) => { const batch = r.db.batch.bind(r.db); r.db.batch = (async (l: never[]) => { r.db.batch = batch as never; await first(); return batch(l); }) as never; };
/** The same for a single statement that matches. */
const beforeRun = (r: { db: D1Database }, re: RegExp, first: () => Promise<unknown>) => {
  const prepare = r.db.prepare.bind(r.db);
  r.db.prepare = ((sql: string) => {
    if (!re.test(sql)) return prepare(sql);
    r.db.prepare = prepare;
    return { bind: (...a: unknown[]) => ({ run: async () => { await first(); return prepare(sql).bind(...a).run(); } }) };
  }) as never;
};
const asked = async () => { const r = await setup(); await r.post(mailCard); await attach(r, 'gmail:1', mail()); await r.press(r.button('✉️ Send')); return { r, yes: r.button(/^Yes, send/), no: r.button('Cancel') }; };

test('Yes and Cancel at the same moment: the first to be written counts, and the other one says so', async () => {
  const a = await asked();
  let said: unknown;
  before(a.r, async () => { said = await a.r.press(a.no); });
  assert.match(String(await a.r.press(a.yes)), /confirmation expired/);
  assert.deepEqual([said, a.r.events.length, await sends(a.r), (await carried(a.r)).s], ['cancelled', 0, [], 'ready'], 'cancelled means that nothing goes out');

  const b = await asked();
  before(b.r, async () => { said = await b.r.press(b.yes); });
  assert.equal(await b.r.press(b.no), 'already sending');
  assert.deepEqual([said, b.r.events.length, (await sends(b.r)).map(x => x.state), (await carried(b.r)).s], ['sending', 1, ['queued'], 'sending']);
});

test('two Yes at the same moment are one job, on one card and on two cards with the same draft, also for a retry', async () => {
  const { r, yes } = await asked();
  before(r, () => r.press(yes));
  assert.equal(await r.press(yes), 'already sending');
  assert.deepEqual([r.events.length, (await sends(r)).length], [1, 1]);
  await done(r, queued(r), { state: 'failed', reason: 'no network' });
  await r.press(r.button('✉️ Send'), T0 + 3 * MIN);
  const one = r.button(/^Yes, send/);
  await r.post({ ...mailCard, id: 'gmail:2' });
  await attach(r, 'gmail:2', mail());
  await r.press(`v1:${(await r.get('gmail:2')).short}:send_draft`, T0 + 3 * MIN);
  const two = r.button(/^Yes, send/);
  assert.notEqual(one, two);
  before(r, () => r.press(two, T0 + 3 * MIN));
  assert.equal(await r.press(one, T0 + 3 * MIN), 'already sending');
  assert.deepEqual([r.events.length, (await sends(r)).map(x => [x.state, x.item_id])], [2, [['queued', 'gmail:2']]]);
});

test('a card closed while Yes is on its way sends nothing', async () => {
  const { r, yes } = await asked();
  before(r, () => r.press(`v1:${r.button('Cancel').split(':')[1]}:done`));
  assert.equal(await r.press(yes), 'not allowed');
  assert.deepEqual([r.events.length, await sends(r)], [0, []]);
});

test('a note written on the card from an older read does not bring an answered question back', async () => {
  const { r, yes } = await asked(), read = await r.get('gmail:1');
  await r.press(yes);
  await setDetail(r.db, read, 'more about it', T0 + 2 * MIN, 'job');
  await attachReply(r.db, read, { text: 'Hi', hash: 'c'.repeat(64), at: T0 }, T0 + 2 * MIN);
  const p = (await r.get('gmail:1')).payload as any;
  assert.deepEqual([p.draft_state.s, p.detail, p.reply.text], ['sending', 'more about it', 'Hi']);
});

test('the hourly tick never overwrites a result that arrived while it was looking', async () => {
  const late = T0 + 60 * MIN;
  for (const [what, first, state, card] of [
    ['sent', (r: Rig, id: number) => done(r, id, { state: 'sent' }, late), 'sent', 'done'],
    ['taken by the runner', (r: Rig, id: number) => route(r, 'POST', `/owner/draft-send/${id}/claim`, { event_id: 1 }, late), 'sending', 'shown'],
  ] as const) {
    const { r, yes } = await asked();
    await r.press(yes);
    const id = queued(r);
    beforeRun(r, /^UPDATE draft_sends SET state = \?/, () => first(r, id));
    assert.equal(await expireStaleSends(r.db, late, TZ), 0, what);
    assert.deepEqual([(await sends(r))[0].state, (await r.get('gmail:1')).state], [state, card], what);
    assert.notEqual((await carried(r)).s, 'failed', what);
  }
});

test('sent is final: a failure written at the same moment changes neither the send nor its card, in either order', async () => {
  const { r, yes } = await asked();
  await r.press(yes);
  const id = queued(r);
  beforeRun(r, /^UPDATE draft_sends SET state = \?/, () => done(r, id, { state: 'sent' }));
  await done(r, id, { state: 'failed', reason: 'late' });
  assert.deepEqual([(await sends(r))[0].state, (await r.get('gmail:1')).state, (await carried(r)).s], ['sent', 'done', 'sent']);

  const b = await asked();
  await b.r.press(b.yes);
  before(b.r, () => done(b.r, queued(b.r), { state: 'sent' }));   // between the failure on record and the card
  await done(b.r, queued(b.r), { state: 'failed', reason: 'late' });
  assert.deepEqual([(await sends(b.r))[0].state, (await b.r.get('gmail:1')).state, (await carried(b.r)).s], ['sent', 'done', 'sent']);
});

test('an Undo takes back the tap it was pressed for, not an answer given meanwhile', async () => {
  const { db, post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  await press(button('Yes'));
  const undo = button(/Undo/);
  before({ db }, async () => { await press(undo); await press(button('No')); });
  assert.match(String(await press(undo)), /already closed/);
  const it = await get('q:1');
  assert.deepEqual([it.state, (it.payload as any).answer], ['done', 'no']);
});

test('an answer is not reported under the question that replaced it; the answer to the new one is', async () => {
  const { db, post, press, button } = await setup(), taps = async () => (await recentTaps(db, OWNER, 0)).map(x => [x.note, x.title]);
  await post(ask([YES, NO]));
  await press(button('Yes'));
  assert.deepEqual(await taps(), [['answer:yes', 'Renew the domain?']]);
  await post(ask([YES, NO], 'Delete the domain?'), T0 + 2 * MIN);
  assert.deepEqual(await taps(), [['answer:yes', '']], 'the answer is kept, the title is not its own any more');
  assert.deepEqual((await recentTaps(db, OWNER, 0)).map(x => [x.payload, x.superseded]), [[null, 1]]);
  await press(button('No'), T0 + 3 * MIN);
  assert.deepEqual(await taps(), [['answer:yes', ''], ['answer:no', 'Delete the domain?']]);
});

test('an Undo that arrives after the card was reopened and answered again takes nothing back', async () => {
  const { post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  await press(button('Yes'));
  const late = button(/Undo/);   // its first delivery was lost before anything was written
  await press(late, T0 + MIN + 1000);
  await press(button('No'), T0 + MIN + 2000);
  assert.match(String(await press(late, T0 + MIN + 3000)), /already closed/);
  assert.match(String(await press(`v1:${(await get('q:1')).short}:un`, T0 + MIN + 3000)), /already closed/, 'the format before');
  assert.equal(((await get('q:1')).payload as any).answer, 'no');
  await press(button(/Undo/), T0 + MIN + 4000);
  assert.equal((await get('q:1')).state, 'shown', 'its own Undo works');
});

test('Cancel never says «cancelled» about a mail that is on its way from another card', async () => {
  for (const early of [true, false]) {
    const { r, yes } = await asked();
    await r.post({ ...mailCard, id: 'gmail:2' });
    await attach(r, 'gmail:2', mail());
    await r.press(`v1:${(await r.get('gmail:2')).short}:send_draft`);
    const no = r.button('Cancel');
    assert.ok(no.includes((await r.get('gmail:2')).short));
    if (early) await r.press(yes); else before(r, () => r.press(yes));
    assert.equal(await r.press(no), 'already sending');
    assert.deepEqual([r.events.length, ((await r.get('gmail:2')).payload as any).draft_state.s], [1, 'ready']);
  }
});

test('a draft that goes on in other messages has no Send, and an open question about one is refused', async () => {
  const r = await setup();
  await r.post(mailCard);
  await attach(r, 'gmail:1', mail({ more: 1 }));
  assert.ok(!r.shown().some(k => /Send/.test(k.text)));
  assert.match(lastText(r), /^<b>⚠️ the draft does not fit/);
  assert.match(String(await r.press(`v1:${(await r.get('gmail:1')).short}:send_draft`)), /does not fit/);
  const b = await asked();
  await b.r.db.prepare("UPDATE items SET payload = json_set(payload, '$.draft.more', 1)").run();   // asked by the version before
  assert.match(String(await b.r.press(b.yes)), /does not fit/);
  assert.equal(b.r.events.length, 0);
});

const job = (r: Rig, id: number, s: string) => enqueue(r.db, { user_id: OWNER, session_id: s, text: `send_draft ${id}`, priority: 1, action: 'send_draft' }, T0);
const lease = async (r: Rig, now: number) => { const e = (await pull(r.db, 'interactive', now))!; return { event_id: e.id, lease_id: e.lease_id! }; };
const claim = async (r: Rig, id: number, run: object, now: number) => (await route(r, 'POST', `/owner/draft-send/${id}/claim`, run, now)).body;
const holder = async (r: Rig) => ({ ...(await r.db.prepare('SELECT state, event_id, lease_id FROM draft_sends').first())! });
const GO = { ok: true, state: 'sending' }, LOOK = { ok: false, state: 'sending', recover: true }, WAIT = { ok: false, state: 'sending' };

test('a send with several jobs is started by one; another takes over only when that one is gone, only to look, and holds it then', async () => {
  const { r, yes } = await asked();
  await r.press(yes);
  const id = queued(r);
  for (const s of ['s1', 's2', 's3']) await job(r, id, s);
  const [one, two, three] = [await lease(r, T0 + MIN), await lease(r, T0 + MIN), await lease(r, T0 + MIN)];
  assert.deepEqual(await claim(r, id, one, T0 + MIN), GO);
  assert.deepEqual(await claim(r, id, two, T0 + MIN), WAIT);
  assert.deepEqual(await claim(r, id, one, T0 + MIN), LOOK, 'the permission is given once, also to the same run');
  await r.db.prepare("UPDATE events SET status = 'failed' WHERE id = ?").bind(one.event_id).run();
  assert.deepEqual(await claim(r, id, two, T0 + MIN), LOOK);
  assert.deepEqual(await holder(r), { state: 'sending', ...two });
  assert.deepEqual(await claim(r, id, three, T0 + MIN), WAIT, 'the second one is alive');
  assert.deepEqual(await claim(r, id, {}, T0 + MIN), WAIT, 'nobody takes a send over without saying who he is');
  assert.deepEqual(await claim(r, id, { event_id: three.event_id }, T0 + MIN), WAIT);
  assert.deepEqual(await holder(r), { state: 'sending', ...two });
});

test('the same job leased again is another run: it never gets the permission too, and only the run that has the send can report a failure', async () => {
  const start = async () => {
    const { r, yes } = await asked();
    await r.press(yes);
    const id = queued(r);
    await job(r, id, 's1');
    const first = await lease(r, T0 + MIN);
    assert.deepEqual(await claim(r, id, first, T0 + MIN), GO);
    const again = await lease(r, T0 + 10 * MIN);   // the first run is suspended and its lease ran out
    assert.equal(again.event_id, first.event_id);
    return { r, id, first, again };
  };
  const { r, id, first, again } = await start();
  assert.deepEqual(await claim(r, id, again, T0 + 10 * MIN), LOOK);
  assert.deepEqual(await claim(r, id, first, T0 + 10 * MIN), WAIT);
  for (const run of [first, {}, { event_id: again.event_id }]) assert.equal((await done(r, id, { state: 'failed', reason: 'late', ...run }, T0 + 10 * MIN)).status, 409);
  assert.deepEqual(await holder(r), { state: 'sending', ...again });
  assert.equal((await carried(r)).s, 'sending');
  assert.equal((await done(r, id, { state: 'sent', ...first }, T0 + 10 * MIN)).status, 200, 'that it went out is true whoever says it');
  assert.deepEqual([(await sends(r))[0].state, (await r.get('gmail:1')).state], ['sent', 'done']);

  const b = await start();   // the tick gives up on the first run, he says Yes again, and only then does the first run speak
  assert.equal(await expireStaleSends(b.r.db, T0 + 60 * MIN, TZ), 1);
  await b.r.press(`v1:${(await b.r.get('gmail:1')).short}:send_draft`, T0 + 61 * MIN);
  assert.equal(await b.r.press(b.r.button(/^Yes, send/), T0 + 61 * MIN), 'sending');
  assert.equal((await done(b.r, b.id, { state: 'failed', reason: 'late', ...b.first }, T0 + 61 * MIN)).status, 409);
  assert.equal((await sends(b.r))[0].state, 'queued');
  await b.r.db.prepare("UPDATE events SET status = 'failed'").run();
  await job(b.r, b.id, 's2');
  const next = await lease(b.r, T0 + 61 * MIN);
  assert.deepEqual(await claim(b.r, b.id, { ...next, lease_id: 'forged' }, T0 + 61 * MIN), { ok: false, state: 'queued' });
  assert.deepEqual(await claim(b.r, b.id, next, T0 + 61 * MIN), { ...GO, recover: true }, 'nobody knows how the first try ended: look before sending');
  assert.equal((await done(b.r, b.id, { state: 'failed', reason: 'no network', ...next }, T0 + 62 * MIN)).status, 200);
  assert.deepEqual([(await carried(b.r)).s, (await carried(b.r)).note, (await holder(b.r)).lease_id], ['failed', 'no network', null], 'its own word ends the attempt');
});

test('a runner that does not give its lease still sends and reports, but every retry is told to look first', async () => {
  const { r, yes } = await asked();
  await r.press(yes);
  const id = queued(r);
  assert.deepEqual(await claim(r, id, { event_id: 1 }, T0 + MIN), GO);
  assert.equal((await done(r, id, { state: 'failed', reason: 'no network' })).status, 200);
  await r.press(r.button('✉️ Send'), T0 + 3 * MIN);
  await r.press(r.button(/^Yes, send/), T0 + 3 * MIN);
  assert.deepEqual(await claim(r, id, { event_id: 2 }, T0 + 3 * MIN), { ...GO, recover: true });
});

test('a Yes that is being handled finds its question closed by a Cancel of the same mail on another card', async () => {
  const { r, yes } = await asked();
  for (const [id, d] of [['gmail:2', mail()], ['gmail:3', mail({ id: 'r-3', hash: 'c'.repeat(64) })]] as const) {
    await r.post({ ...mailCard, id });
    await attach(r, id, d);
    await r.press(`v1:${(await r.get(id)).short}:send_draft`);
  }
  let said: unknown;
  const two = `v1:${(await r.get('gmail:2')).short}:sn`, state = async (id: string) => ((await r.get(id)).payload as any).draft_state.s;
  before(r, async () => { said = await r.press(two); });
  assert.match(String(await r.press(yes)), /confirmation expired/);
  assert.deepEqual([said, r.events.length, await sends(r)], ['cancelled', 0, []]);
  assert.deepEqual([await state('gmail:1'), await state('gmail:2'), await state('gmail:3')], ['ready', 'ready', 'confirm'], 'another mail keeps its question');
  assert.equal((await itemLog(r.db, OWNER, 'gmail:1')).at(-1)!.note, 'confirm cancelled');
  assert.match(String(await r.press(`v1:${(await r.get('gmail:1')).short}:send_draft`)), /Really send/);
  assert.equal(await r.press(r.button(/^Yes, send/)), 'sending', 'a fresh question can be answered');
});

test('a Cancel leaves the Undo of another card about the same mail alone, and that card comes back without its question', async () => {
  const { r } = await asked();
  await r.post({ ...mailCard, id: 'gmail:2' });
  await attach(r, 'gmail:2', mail());
  const one = (await r.get('gmail:1')).short, two = (await r.get('gmail:2')).short;
  await r.press(`v1:${two}:send_draft`);
  await r.press(`v1:${two}:done`, T0 + 1000);
  const undo = r.button(/Undo/);
  assert.ok(undo.includes(two));
  assert.equal(await r.press(`v1:${one}:sn`, T0 + 2000), 'cancelled');
  await r.press(undo, T0 + 3000);
  const back = await r.get('gmail:2');
  assert.deepEqual([back.state !== 'done', (back.payload as any).draft_state.s], [true, 'ready']);
});

test('an Undo that has checked its card and then waits takes nothing back when the card was asked and answered again', async () => {
  const { db, post, press, button, get } = await setup();
  await post(ask([YES, NO]));
  await press(button('Yes'));
  const undo = button(/Undo/), prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {   // it has compared its revision and is about to look at the log
    if (!/^SELECT n, .* FROM item_log/.test(sql)) return prepare(sql);
    db.prepare = prepare;
    return { bind: (...a: unknown[]) => ({ first: async () => { await press(undo); await press(button('No')); return prepare(sql).bind(...a).first(); } }) };
  }) as never;
  await press(undo);
  const it = await get('q:1');
  assert.deepEqual([it.state, (it.payload as any).answer], ['done', 'no']);
  assert.deepEqual((await recentTaps(db, OWNER, 0)).map(x => x.note), ['answer:no']);
});

test('a card whose message was being sent when the worker died is shown again, and its answers work', async () => {
  for (const claimed of ['now', 'by the version before'] as const) {
    const r = await setup(), { db, tg, post, press, button, get } = r;
    await post(ask([YES, NO]));
    await db.prepare("UPDATE items SET state = 'new', msg_state = 'collapsed'").run();   // it woke up: a new message replaces the old one
    const send = tg.send, sent = () => tg.calls.filter(c => c.op === 'send').length, was = sent();
    await new Promise<void>(died => { tg.send = () => { died(); return new Promise(() => undefined); }; void reconcile(db, tg, OWNER, T0, TZ, noSleep); });
    tg.send = send;
    assert.equal((await get('q:1')).msg_state, 'sending');
    await reconcile(db, tg, OWNER, T0 + 5 * MIN, TZ, noSleep);
    assert.equal(sent(), was, 'it may still be on its way');
    if (claimed !== 'now') await db.prepare('UPDATE items SET msg_claimed_at = NULL, msg_before = NULL').run();
    const ops = tg.calls.length;
    await reconcile(db, tg, OWNER, T0 + 11 * MIN, TZ, noSleep);
    assert.deepEqual(tg.calls.slice(ops).map(c => c.op), claimed === 'now' ? ['send', 'delete'] : ['edit']);
    assert.equal((await get('q:1')).msg_state, 'live');
    assert.equal(await press(button('Yes'), T0 + 12 * MIN), 'Yes');
  }
});

test('a send that ends on a closed card never marks a draft attached in the same moment, and a closed card takes no draft', async () => {
  const { r, yes } = await asked(), open = await r.get('gmail:1');
  await r.press(yes);
  await r.press(`v1:${open.short}:done`);
  before(r, () => r.db.prepare("UPDATE items SET payload = json_set(payload, '$.draft.id', 'r-2', '$.draft_state', json('{\"s\":\"ready\",\"at\":1}'))").run());   // a job of the version before
  await done(r, queued(r), { state: 'sent' });
  assert.deepEqual([(await carried(r)).draft.id, (await carried(r)).s], ['r-2', 'ready']);
  assert.equal((await attachDraft(r.db, open, mail({ id: 'r-3' }) as never, T0 + 3 * MIN)).ok, false);
  assert.equal((await carried(r)).draft.id, 'r-2');
});
