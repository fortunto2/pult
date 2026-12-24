// A job and the card it was started from: who may run it, whose content its result speaks about, and what the owner sent along.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createApp } from './app.ts';
import { cards, configureCards } from './cardconfig.ts';
import { digestViews } from './digest.ts';
import type { Env } from './env.ts';
import { cardRev, undoRev } from './grammar.ts';
import { hourly } from './hourly.ts';
import { grammyTg } from './tg.ts';
import { beat, enqueue, finish, getEvent, pull, recordLiveSeen, recover, requestStop } from './queue.ts';
import { callbackData, keyboard, render } from './render.ts';
import { getItem } from './store.ts';
import { liveSession } from './sessions.ts';
import { putSetting } from './settings.ts';
import { dropParts } from './streams.ts';
import { makeDb } from './testkit.ts';
import { telegramStub } from './tgstub.ts';

const OWNER = 42, stub = await telegramStub();
after(() => stub.close());
const app = createApp();
const env = (): Env => ({ CHAT_ID: String(OWNER), TELEGRAM_BOT_TOKEN: '123:test', TG_SECRET: 's', RUN_KEY: 'k', DB: makeDb(), TELEGRAM_API_ROOT: stub.root, OWNER_TZ: 'UTC' });
const api = async (e: Env, path: string, body: unknown) => (await app.fetch(new Request(`https://w.test${path}`, { method: 'POST', headers: { Authorization: 'Bearer k' }, body: JSON.stringify(body) }), e)).json() as Promise<Record<string, any>>;
const who = { id: OWNER, is_bot: false, first_name: 'x' }, chat = { id: OWNER, type: 'private' };
let updates = 100;
const hook = (e: Env, body: object) => app.fetch(new Request('https://w.test/tg', { method: 'POST', body: JSON.stringify({ update_id: ++updates, ...body }), headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 's' } }), e);
const press = (e: Env, data: string) => hook(e, { callback_query: { id: `q${updates}`, from: who, chat_instance: 'c', data, message: { message_id: 7, date: 1, chat } } });
const reply = (e: Env, message_id: number, to: number, more: object) => hook(e, { message: { message_id, date: 1, chat, from: who, reply_to_message: { message_id: to, date: 1, chat }, ...more } });
const put = (e: Env, title = 'Invoice 1', more: object = {}) => api(e, '/items', { id: 'mail:1', title, custom_actions: [{ label: 'More', instruction: 'gather' }, { label: 'Check', instruction: 'check it' }], ...more });
const card = async (e: Env) => (await getItem(e.DB, OWNER, 'mail:1'))!;
const custom = async (e: Env, id: string) => { const c = await card(e); await press(e, callbackData(c.short, id, cardRev(c))); };
const lease = async (e: Env) => (await api(e, '/events/pull', { slot: 'interactive' })).event;
const ack = (e: Env, ev: { id: number; lease_id: string }, more: object) => api(e, `/events/${ev.id}/ack`, { status: 'done', lease_id: ev.lease_id, ...more });

test('two consumers that pull at the same moment never run one session twice', async () => {
  const e = env(), now = Date.now();
  await api(e, '/events/pull', { slot: 'interactive' });   // the schema
  const s = await liveSession(e.DB, OWNER, 'term', now, 'UTC');
  await enqueue(e.DB, { user_id: OWNER, session_id: s.id, text: 'plain words', priority: 0 }, now);
  await enqueue(e.DB, { user_id: OWNER, session_id: s.id, text: 'a card job', priority: 1, item_id: 'mail:1', action: 'c1' }, now);
  await recordLiveSeen(e.DB, s.id, now);   // the terminal is attached: the plain words are its, the card job is the runner's
  // the runner has read its candidate; the terminal takes the other event before the runner writes
  const prepare = e.DB.prepare.bind(e.DB); let other: Awaited<ReturnType<typeof pull>> | undefined;
  e.DB.prepare = (sql: string) => {
    const st = prepare(sql);
    if (!/^UPDATE events SET status = 'running'/.test(sql) || other !== undefined) return st;
    other = null;
    const bind = st.bind.bind(st);
    st.bind = (...a: unknown[]) => { const b = bind(...a), run = b.run.bind(b); b.run = (async () => { other = await pull(e.DB, 'live', now, s.id); return run(); }) as never; return b; };
    return st;
  };
  const mine = await pull(e.DB, 'interactive', now);
  const running = (await prepare("SELECT id FROM events WHERE status = 'running'").all()).results.length;
  assert.equal(running, 1); assert.equal(mine, null); assert.equal(other!.text, 'plain words');
});

test('a turn the owner stopped is not run again when its runner dies', async () => {
  const e = env(), now = Date.now();
  await api(e, '/events/pull', { slot: 'interactive' });
  const id = await enqueue(e.DB, { user_id: OWNER, session_id: 's1', text: 'long', priority: 0 }, now), ev = (await pull(e.DB, 'interactive', now))!;
  await requestStop(e.DB, OWNER, 's1', now);
  assert.deepEqual(await beat(e.DB, id, ev.lease_id!, now), { ok: true, stop: true });
  assert.equal(await pull(e.DB, 'interactive', now + 10 * 60e3), null);
  assert.equal((await getEvent(e.DB, id))!.status, 'stopped');
});

test('a finished job closes the content it was started for, never the one that replaced it', async () => {
  for (const replaced of [false, true]) {
    const e = env(); await put(e); await custom(e, 'c1');
    const ev = await lease(e);
    if (replaced) await put(e, 'Invoice 2, another sum');
    await ack(e, ev, { item_result: 'done' });
    const c = await card(e);
    assert.deepEqual([c.state, c.working], replaced ? ['new', null] : ['done', null], replaced ? 'back on the list with the new content' : 'closed');
  }
});

test('while another job of the card waits, a finished one settles nothing', async () => {
  const e = env(); await put(e); await custom(e, 'c1');
  const first = await lease(e);
  await custom(e, 'c2');
  for (const item_result of ['reopen', 'done']) {
    await e.DB.prepare("UPDATE events SET status = 'running' WHERE id = ?").bind(first.id).run();
    await ack(e, first, { item_result });
    assert.deepEqual([(await card(e)).state, (await card(e)).working], ['snoozed', 'check it']);
  }
  await ack(e, await lease(e), { item_result: 'reopen' });
  assert.equal((await card(e)).working, null, 'the last one decides');
  await e.DB.prepare("UPDATE events SET status = 'done' WHERE id = ?").bind(first.id).run();
  assert.equal((await ack(e, first, { item_result: 'done' })).ok, true);
  assert.equal((await card(e)).state, 'new', 'the first one, sent again because its answer was lost, no longer decides anything');
});

test('an ack sent again because its answer was lost is accepted, another run\'s is not', async () => {
  const e = env(); await put(e); await custom(e, 'c1');
  const ev = await lease(e);
  assert.equal((await ack(e, ev, { item_result: 'reopen' })).ok, true);
  assert.equal((await ack(e, ev, { item_result: 'reopen' })).ok, true);
  assert.equal((await ack(e, { ...ev, lease_id: 'other' }, {})).ok, false);
  assert.equal((await ack(e, ev, { status: 'failed' })).ok, false);
});

test('a card whose job was stopped in the queue comes back with the next tick; one whose job still waits does not', async () => {
  const e = env(); await put(e); await custom(e, 'c1');
  const tick = () => hourly(e, { send: async () => 9, edit: async () => {}, editMarkup: async () => {}, delete: async () => {}, answerCallback: async () => {}, draft: async () => true } as ReturnType<typeof grammyTg>, 'UTC');
  await tick();
  assert.equal((await card(e)).working, 'gather');
  const { session_id } = (await e.DB.prepare('SELECT session_id FROM events').first<{ session_id: string }>())!;
  await requestStop(e.DB, OWNER, session_id, Date.now());
  await tick();
  assert.equal((await card(e)).working, null);
});

test('a voice note or a file in a reply to a card reaches the job; what is too large is refused aloud', async () => {
  const e = env(); await put(e);
  const mid = (await card(e)).tg_message_id!;
  await reply(e, 60, mid, { voice: { file_id: 'v1', file_size: 1000, mime_type: 'audio/ogg' } });
  const ev = await lease(e);
  assert.equal(ev.action, 'reply'); assert.equal(ev.item_id, 'mail:1');
  assert.deepEqual(ev.files.map((f: { file_id: string; kind: string }) => [f.file_id, f.kind]), [['v1', 'voice']]);
  assert.match((await card(e)).working!, /voice note/);
  await ack(e, ev, { item_result: 'reopen' });
  stub.calls.length = 0;
  await reply(e, 61, mid, { document: { file_id: 'd1', file_size: 30 * 1024 * 1024, file_name: 'big.pdf' } });
  assert.equal((await e.DB.prepare('SELECT COUNT(*) AS n FROM events').first<{ n: number }>())!.n, 1, 'no job without its instruction');
  assert.ok(stub.calls.some(c => c.method === 'sendMessage' && /big\.pdf/.test(JSON.stringify(c.body ?? c))));
});

test('Done, Not needed and Later pressed twice around an Undo act once', async () => {
  for (const pick of [(d: string) => d.endsWith(':done'), (d: string) => d.endsWith(':dd'), (d: string) => /:sm_\d+$/.test(d)]) {
    const e = env(); await put(e);
    const c = await card(e), all = ([false, 'drop', true] as const).flatMap(m => keyboard(c, true, m, 0, 0, false, { now: Date.now(), tz: 'UTC' }).inline_keyboard.flat());
    const data = all.map(b => ('callback_data' in b ? b.callback_data : '')).find(pick)!;
    assert.ok(data, 'the button is there');
    await press(e, data);
    const closed = await card(e);
    assert.ok(['done', 'dropped', 'snoozed'].includes(closed.state));
    await press(e, callbackData(c.short, 'un', undoRev(closed)));
    assert.equal((await card(e)).state, 'shown');
    await press(e, data);   // the second press of the double tap, late
    assert.equal((await card(e)).state, 'shown', data);
  }
});

test('a button drawn before it carried a revision still works', async () => {
  for (const [a, state] of [['done', 'done'], ['dd', 'dropped'], ['snooze_1h', 'snoozed']]) {
    const e = env(); await put(e);
    await press(e, callbackData((await card(e)).short, a));
    assert.equal((await card(e)).state, state);
  }
});

test('Fix is offered only where a runner can do it; elsewhere a reply is an ordinary card reply', async () => {
  const e = env();
  try {
    for (const fix of [true, false]) {
      configureCards({ fix });
      await put(e, `Answer ${fix}`);
      await api(e, '/items/mail%3A1/reply-draft', { text: 'Hello, yes.', hash: (fix ? 'a' : 'b').repeat(64) });
      const c = await card(e);
      assert.equal(JSON.stringify(keyboard(c)).includes(':fix_draft'), fix);
      await reply(e, fix ? 70 : 71, c.tg_message_id!, { text: 'shorter' });
      const ev = await lease(e);
      assert.equal(ev.action, fix ? 'reply_fix' : 'reply');
      await ack(e, ev, { item_result: 'reopen' });
    }
  } finally { configureCards({ fix: true }); }
  assert.equal(cards.fix, true);
});

test('the parts of a long note live and end together', async () => {
  const e = env(), note = (id: string, body: string, parts?: number) => api(e, '/items', { id, kind: 'digest', title: 'T', body, parts, ...(parts ? {} : { payload: { part_of: id.replace(/\.\d+$/, '') } }) });
  const open = async () => (await e.DB.prepare("SELECT id FROM items WHERE state IN ('new','shown') ORDER BY id").all<{ id: string }>()).results.map(r => r.id);
  await note('standup-2026-01-05', 'a', 3); await note('standup-2026-01-05.2', 'b'); await note('standup-2026-01-05.3', 'c');
  assert.deepEqual(await open(), ['standup-2026-01-05', 'standup-2026-01-05.2', 'standup-2026-01-05.3'], 'a part does not close the first one');
  await note('standup-2026-01-05', 'a', 2);
  assert.deepEqual(await open(), ['standup-2026-01-05', 'standup-2026-01-05.2'], 'a shorter version leaves no old end behind, also when its first part is the same');
  await note('standup-2026-01-05', 'a', 3); await note('standup-2026-01-05.3', 'c');
  assert.equal((await open()).length, 3, 'the same end is shown again');
  await note('standup-2026-01-06', 'd', 1);
  assert.deepEqual(await open(), ['standup-2026-01-06'], 'the next day closes all of it');
});

test('a note that fits as it was written is never cut because its layout is longer', async () => {
  const body = `## ${'A long section title '.repeat(3)}\n${Array.from({ length: 80 }, (_, n) => `- fact number ${n} with a few words`).join('\n')}`;
  assert.ok(body.length < 3500 && digestViews('T', body).text.length > 4000);
  const e = env(); await api(e, '/items', { id: 'd1', kind: 'digest', title: 'T', body, parts: 1 });
  const item = (await getItem(e.DB, OWNER, 'd1'))!, op = render([{ ...item, msg_state: 'none' }], Date.now())[0];
  assert.ok((op.pm ?? op.text!).length <= 4000);
  assert.match(op.pm ?? op.text!, /fact number 79/);
});

test('a job that failed never closes its card, and neither does one nobody knows the content of', async () => {
  const e = env();
  for (const [n, more] of [[1, { status: 'failed' }], [2, {}]] as const) {
    await put(e, `Invoice ${n}`); await custom(e, 'c1');
    const ev = await lease(e);
    if (n === 2) await e.DB.prepare('UPDATE events SET item_rev = NULL WHERE id = ?').bind(ev.id).run();   // queued before the column was there
    await ack(e, ev, { item_result: 'done', ...more });
    assert.deepEqual([(await card(e)).state, (await card(e)).working], ['new', null]);
  }
});

test('an extension that queues a card job by itself gets the revision of the card', async () => {
  const e = env(); await put(e);
  const id = await enqueue(e.DB, { user_id: OWNER, session_id: 's1', text: 'x', priority: 1, item_id: 'mail:1', action: 'own' }, Date.now());
  assert.equal((await getEvent(e.DB, id))!.item_rev, cardRev(await card(e)));
});

const quiet = { send: async () => 9, edit: async () => {}, editMarkup: async () => {}, delete: async () => {}, answerCallback: async () => {}, draft: async () => true } as ReturnType<typeof grammyTg>;

test('a verdict whose worker died before the card heard it is told by the next tick', async () => {
  const e = env(); await put(e); await custom(e, 'c1');
  const ev = await lease(e), prepare = e.DB.prepare.bind(e.DB);
  e.DB.prepare = (sql: string) => { if (/^SELECT user_id, item_id, item_rev, settle/.test(sql)) throw new Error('gone'); return prepare(sql); };
  await ack(e, ev, { item_result: 'done' }).catch(() => undefined);
  e.DB.prepare = prepare;
  assert.equal((await card(e)).working, 'gather');
  await hourly(e, quiet, 'UTC');
  assert.equal((await card(e)).state, 'done');
});

test('the tick leaves a card alone while any job of it runs, however old', async () => {
  const e = env(); await put(e); await custom(e, 'c1');
  const first = await lease(e);
  await e.DB.prepare('UPDATE events SET created_at = created_at - 60000 WHERE id = ?').bind(first.id).run();
  await custom(e, 'c2');
  await e.DB.prepare("UPDATE events SET status = 'stopped' WHERE id != ?").bind(first.id).run();
  await hourly(e, quiet, 'UTC');
  assert.equal((await card(e)).working, 'check it');
  await ack(e, first, {});   // it ends without a word about the card: the stopped one is what is left
  await hourly(e, quiet, 'UTC');
  assert.equal((await card(e)).working, null);
});

test('a Stop is kept by a requeue too', async () => {
  const e = env(); await api(e, '/events/pull', { slot: 'interactive' });
  const id = await enqueue(e.DB, { user_id: OWNER, session_id: 's1', text: 'x', priority: 0 }, Date.now()), ev = (await pull(e.DB, 'interactive', Date.now()))!;
  await requestStop(e.DB, OWNER, 's1', Date.now());
  await api(e, `/events/${id}/ack`, { status: 'requeue', lease_id: ev.lease_id });
  assert.equal((await getEvent(e.DB, id))!.status, 'stopped');
});

test('a note of its own whose key looks like a part is left alone', async () => {
  const e = env();
  await api(e, '/items', { id: 'n.2', kind: 'digest', title: 'Own', body: 'b', parts: 1 });
  await api(e, '/items', { id: 'n', kind: 'digest', title: 'T', body: 'a', parts: 1 });
  assert.equal((await getItem(e.DB, OWNER, 'n.2'))!.state, 'shown');
});

test('a note of several messages is not sent again when a decision appears; one of a single message is', async () => {
  const e = env(), now = Date.now();
  await api(e, '/items', { id: 'in', kind: 'inbox', title: 'T', body: 'a', parts: 2 });
  await api(e, '/items', { id: 'in.2', kind: 'inbox', title: 'T 2', body: 'b', payload: { part_of: 'in' } });
  await api(e, '/items', { id: 'one', kind: 'inbox', title: 'T', body: 'a', parts: 1 });
  const items = await Promise.all(['in', 'in.2', 'one'].map(async id => (await getItem(e.DB, OWNER, id))!));
  await put(e);
  const later = { ...(await card(e)), first_seen: now + 60e3 };
  assert.deepEqual(render([...items, later], now + 61e3).filter(o => o.effect === 'bump').map(o => o.item.id), ['one']);
});

test('the details of a card are not written under the content that replaced it', async () => {
  const e = env(); await put(e);
  const rev = cardRev(await card(e));
  assert.equal((await api(e, '/items/mail%3A1/detail', { text: 'about 1', rev })).changed, true);
  await put(e, 'Invoice 2');
  assert.match((await api(e, '/items/mail%3A1/detail', { text: 'about 1 again', rev })).error, /other content/);
});

test('the stock worker offers no Fix', async () => {
  configureCards({ fix: true });
  try { await import('../index.ts'); assert.equal(cards.fix, false); } finally { configureCards({ fix: true }); }
});

/** Two jobs of one card, both leased. */
async function two(e: Env) {
  await put(e); await custom(e, 'c1');
  const a = await lease(e);
  await custom(e, 'c2');
  await e.DB.prepare("UPDATE events SET status = 'running', lease_id = 'LB', leased_until = ? WHERE id != ?").bind(Date.now() + 90e3, a.id).run();
  const b = (await e.DB.prepare("SELECT * FROM events WHERE lease_id = 'LB'").first<{ id: number; lease_id: string }>())!;
  return { a, b };
}

test('the job that ends last has the last word, also over an earlier verdict the card has not heard', async () => {
  const e = env(), { a, b } = await two(e);
  await finish(e.DB, a.id, a.lease_id!, 'done', Date.now(), 'done');   // and its worker dies here
  assert.equal((await ack(e, b as never, { item_result: 'reopen' })).ok, true);
  await hourly(e, quiet, 'UTC');
  assert.deepEqual([(await card(e)).state, (await card(e)).working], ['new', null]);
});

test('a verdict that another job overtakes between the read and the write is not told', async () => {
  const e = env(), { a, b } = await two(e), prepare = e.DB.prepare.bind(e.DB), batch = e.DB.batch.bind(e.DB);
  let telling = false, overtaken = false;
  e.DB.prepare = (sql: string) => { if (/^UPDATE items SET state = \?, snooze_until/.test(sql)) telling = true; return prepare(sql); };
  e.DB.batch = (async (list: D1PreparedStatement[]) => {
    if (telling && !overtaken) { overtaken = true; await finish(e.DB, b.id, b.lease_id, 'done', Date.now(), 'reopen'); }   // B ends before A's write; the card itself has not changed yet
    return batch(list);
  }) as typeof e.DB.batch;
  await ack(e, a, { item_result: 'done' });
  assert.deepEqual([overtaken, (await card(e)).state], [true, 'snoozed'], 'A no longer speaks for the card');
  await hourly(e, quiet, 'UTC');
  assert.deepEqual([(await card(e)).state, (await card(e)).working], ['new', null], 'B does');
});

for (const how of ['in the queue', 'by a requeue', 'when its lease ran out']) test(`a job stopped ${how} also takes the last word from an earlier verdict`, async () => {
  const e = env(), { a, b } = await two(e), now = Date.now();
  await finish(e.DB, a.id, a.lease_id, 'done', now, 'done');   // and its worker dies here
  if (how === 'in the queue') await e.DB.prepare("UPDATE events SET status = 'queued', lease_id = NULL WHERE id = ?").bind(b.id).run();
  await requestStop(e.DB, OWNER, (await getEvent(e.DB, b.id))!.session_id!, now + 1);
  if (how === 'by a requeue') await finish(e.DB, b.id, b.lease_id, 'requeue', now + 1);
  if (how === 'when its lease ran out') { await e.DB.prepare('UPDATE events SET leased_until = 1 WHERE id = ?').bind(b.id).run(); await recover(e.DB, now + 1); }
  assert.equal((await getEvent(e.DB, b.id))!.status, 'stopped');
  await hourly(e, quiet, 'UTC');
  assert.deepEqual([(await card(e)).state, (await card(e)).working], ['new', null]);
});

test('a part of a long note never overwrites a note of its own', async () => {
  const e = env();
  await api(e, '/items', { id: 'n.2', kind: 'digest', title: 'Own', body: 'b' });
  const part = { id: 'n.2', kind: 'digest', title: 'T 2', body: 'c', payload: { part_of: 'n' } };
  assert.match((await api(e, '/items', part)).error, /another note/);
  assert.equal((await getItem(e.DB, OWNER, 'n.2'))!.title, 'Own');
  for (const body of ['c', 'd']) assert.equal((await api(e, '/items', { ...part, id: 'n.3', body })).state, 'shown', 'its own part is written and rewritten');
});

test('details that lose the race with a feed are refused aloud, so the runner sends them to the chat', async () => {
  const e = env(); await put(e);
  const batch = e.DB.batch.bind(e.DB);
  e.DB.batch = (async (list: D1PreparedStatement[]) => { e.DB.batch = batch; await e.DB.prepare("UPDATE items SET hash = 'other' WHERE id = 'mail:1'").run(); return batch(list); }) as typeof e.DB.batch;
  assert.match((await api(e, '/items/mail%3A1/detail', { text: 'about 1' })).error, /changed meanwhile/);
});

test('one broken payload does not stop the other notes', async () => {
  const e = env();
  await api(e, '/items', { id: 'bad', kind: 'digest', title: 'T', body: 'a' });
  await e.DB.prepare("UPDATE items SET payload = '{oops' WHERE id = 'bad'").run();
  assert.equal(await dropParts(e.DB, OWNER, 'n', 1, Date.now()), 0);
});

test('an answer part said again under its key is one message, and its key goes after three days', async () => {
  const e = env(), now = Date.now();
  await enqueue(e.DB, { user_id: OWNER, session_id: 's1', text: 'x', priority: 0 }, now);
  const sid = (await liveSession(e.DB, OWNER, 'x', now, 'UTC')).id, sent = () => stub.calls.filter(c => c.method === 'sendMessage').length, before = sent();
  for (let i = 0; i < 2; i++) await api(e, `/sessions/${sid}/say`, { text: 'part', key: 'ans:7:1' });
  assert.equal(sent() - before, 1);
  await putSetting(e.DB, 'other', '1', now - 9 * 86400e3);
  const keys = async () => (await e.DB.prepare("SELECT key FROM settings WHERE key IN ('key:ans:7:1','other') ORDER BY key").all<{ key: string }>()).results.map(r => r.key);
  await hourly(e, quiet, 'UTC', now + 86400e3);
  assert.deepEqual(await keys(), ['key:ans:7:1', 'other']);
  await hourly(e, quiet, 'UTC', now + 4 * 86400e3);
  assert.deepEqual(await keys(), ['other']);
});
