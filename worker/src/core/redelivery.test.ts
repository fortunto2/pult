// Telegram delivers an update again until it gets a 200. The second delivery must neither run a job twice nor lose one.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createApp } from './app.ts';
import { cards, resetCards } from './cardconfig.ts';
import { addActions } from './contract.ts';
import type { Env } from './env.ts';
import { confirmToken } from './drafts.ts';
import { cardRev, undoRev } from './grammar.ts';
import { CORE_MIGRATIONS, migrate } from './migrations.ts';
import { enqueue } from './queue.ts';
import { callbackData } from './render.ts';
import { applyUnwork, applyWork, getItem } from './store.ts';
import { putSetting } from './settings.ts';
import { makeDb } from './testkit.ts';
import { telegramStub } from './tgstub.ts';

const OWNER = 42, stub = await telegramStub();
after(() => stub.close());
addActions({ check_it: { tier: 'task', label: 'Check' } } as never);
const claimed: string[] = [];
const app = createApp({ extensions: [{ name: 'notes', ownerMessage: async c => { claimed.push(c.text); return false; } }] });
const env = (): Env => ({ CHAT_ID: String(OWNER), TELEGRAM_BOT_TOKEN: '123:test', TG_SECRET: 's', RUN_KEY: 'k', DB: makeDb(), TELEGRAM_API_ROOT: stub.root, OWNER_TZ: 'UTC' });
const hook = (e: Env, body: unknown) => app.fetch(new Request('https://w.test/tg', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 's' } }), e);
const who = { id: OWNER, is_bot: false, first_name: 'x' }, chat = { id: OWNER, type: 'private' };
const msg = (update_id: number, message_id: number, text: string, more: object = {}) => ({ update_id, message: { message_id, date: 1, chat, from: who, text, ...more } });
const press = (update_id: number, id: string, data: string) => ({ update_id, callback_query: { id, from: who, chat_instance: 'c', data, message: { message_id: 7, date: 1, chat } } });
const events = async (e: Env) => (await e.DB.prepare('SELECT * FROM events ORDER BY id').all<{ id: number; text: string; action: string; session_id: string }>()).results;
const card = async (e: Env) => {
  const custom_actions = [{ label: 'More', instruction: 'gather the details' }];
  await app.fetch(new Request('https://w.test/items', { method: 'POST', headers: { Authorization: 'Bearer k' }, body: JSON.stringify({ id: 'mail:1', title: 'A card', actions: ['done', 'check_it'], custom_actions }) }), e);
  return (await getItem(e.DB, OWNER, 'mail:1'))!;   // shown as message 7 by the stub
};
/** The runner finished the event and the card is back on the list. */
const finished = async (e: Env) => { await e.DB.prepare("UPDATE events SET status = 'done'").run(); await applyUnwork(e.DB, (await getItem(e.DB, OWNER, 'mail:1'))!, Date.now(), 'runner'); };
/** The first statement that matches fails once, as a D1 hiccup does. */
const failOnce = (e: Env, re: RegExp, skip = 0) => {
  const prepare = e.DB.prepare.bind(e.DB); let n = 0;
  e.DB.prepare = sql => { if (re.test(sql) && n++ === skip) throw new Error('D1 is busy'); return prepare(sql); };
  return () => assert.ok(n > skip, `nothing matched ${re}`);   // call it at the end: the failure has happened
};

test('a message whose answer was lost is one job, and stays in the session it was queued in', async () => {
  const e = env(), u = msg(900, 50, 'pay the hosting bill');
  claimed.length = 0;
  await hook(e, u);
  await hook(e, msg(901, 51, '/new other', { entities: [{ type: 'bot_command', offset: 0, length: 4 }] }));
  assert.equal((await hook(e, u)).status, 200);
  const [ev, ...rest] = await events(e);
  assert.equal(rest.length, 0);
  assert.equal((await e.DB.prepare('SELECT session_id FROM session_msgs WHERE tg_message_id = 50').first<{ session_id: string }>())!.session_id, ev.session_id);
  assert.deepEqual(claimed, ['pay the hosting bill'], 'an extension does not get it twice either');
});

test('the same words sent again are a new job, also under an update id that came up before', async () => {
  const e = env();
  for (const [u, m] of [[900, 50], [901, 51], [900, 52]]) await hook(e, msg(u, m, 'again'));
  assert.equal((await events(e)).length, 3);
});

test('two deliveries at the same time are one job', async () => {
  const e = env(), u = msg(900, 50, 'pay the hosting bill');
  assert.deepEqual((await Promise.all([hook(e, u), hook(e, u)])).map(r => r.status), [200, 200]);
  assert.equal((await events(e)).length, 1);
});

test('an update that failed half way succeeds on the next delivery, with one job', async () => {
  for (const broken of [/^INSERT INTO events/, /^UPDATE sessions SET last_active/, /INTO settings/]) {
    const e = env(), u = msg(900, 50, 'pay the hosting bill');
    await putSetting(e.DB, 'pause:until', String(Math.floor(Date.now() / 1000) + 3600));
    failOnce(e, broken);
    await assert.rejects(hook(e, u), /D1 is busy/, String(broken));
    assert.equal((await hook(e, u)).status, 200);
    assert.deepEqual((await events(e)).map(x => x.text), ['pay the hosting bill'], String(broken));
    assert.match(stub.calls.filter(c => c.method === 'sendMessage').at(-1)!.body.text, /limit/i, 'the line about the pause is not lost');
  }
});

test('a reply to a card: a lost answer does not run it twice or mark the card again, a failed insert is made up for', async () => {
  const e = env(), u = msg(900, 50, 'approve it', { reply_to_message: { message_id: 7, date: 1, chat } });
  await card(e);
  failOnce(e, /^INSERT INTO events/);
  await assert.rejects(hook(e, u), /D1 is busy/);
  await hook(e, u);
  assert.equal((await events(e)).length, 1);
  assert.equal((await getItem(e.DB, OWNER, 'mail:1'))!.working, 'approve it');
  await finished(e);
  await hook(e, u);
  assert.equal((await events(e)).length, 1);
  assert.equal((await getItem(e.DB, OWNER, 'mail:1'))!.working, null, 'no job would ever take it out of «working»');
});

test('a button press delivered again after its job ended is one job; the next press is another', async () => {
  const e = env(), it = await card(e), data = callbackData(it.short, 'c1', cardRev(it));
  await hook(e, press(900, 'q1', data));
  await finished(e);
  await hook(e, press(900, 'q1', data));
  assert.equal((await events(e)).length, 1);
  assert.equal((await getItem(e.DB, OWNER, 'mail:1'))!.working, null);
  await hook(e, press(901, 'q2', data));
  assert.equal((await events(e)).length, 2);
});

test('a button press that failed after it marked the card is made up for by the next delivery; another tap meanwhile is not a job', async () => {
  Object.assign(cards, { groups: { mail: 'mail' }, replyGroups: ['mail'] });
  try {
    for (const [action, broken] of [['c1', /^INSERT INTO events/], ['c1', /FROM sessions/], ['rp', /^INSERT INTO events/], ['rp', /FROM sessions/]] as const) {
      const e = env(), it = await card(e), data = callbackData(it.short, action, action === 'c1' ? cardRev(it) : undefined), what = `${action} ${broken}`;
      failOnce(e, broken);
      await assert.rejects(hook(e, press(900, 'q1', data)), /D1 is busy/, what);
      assert.ok((await getItem(e.DB, OWNER, 'mail:1'))!.working, what);
      await hook(e, press(901, 'q2', data));
      assert.equal((await events(e)).length, 0, `${what}: a second tap`);
      assert.deepEqual((await Promise.all([hook(e, press(900, 'q1', data)), hook(e, press(900, 'q1', data))])).map(r => r.status), [200, 200]);
      assert.deepEqual((await events(e)).map(x => x.action), [action === 'c1' ? 'c1' : 'reply_draft'], what);
      await finished(e);
      await hook(e, press(900, 'q1', data));
      assert.equal((await events(e)).length, 1, what);
      assert.equal((await getItem(e.DB, OWNER, 'mail:1'))!.working, null, what);
    }
  } finally { resetCards(); }
});

test('a button\'s job goes out when the render of its card failed', async () => {
  const e = env(), it = await card(e);
  failOnce(e, /AS n FROM items WHERE user_id = \? AND held = 1/);
  assert.equal((await hook(e, press(900, 'q1', callbackData(it.short, 'c1', cardRev(it))))).status, 200);
  assert.equal((await events(e)).length, 1);
});

test('a deployment\'s own button that queues two jobs gets both, once each, when the second insert failed', async () => {
  const e = env();
  cards.onAction = async c => {
    await applyWork(c.db, c.item, 'checking', c.now, 'user:42', 'button', true);
    for (const text of ['first', 'second']) await c.enqueue!({ id: c.now, at: c.now, text, quoted: '', from: { id: OWNER, name: 'x' }, action: 'check_it', item: { id: c.item.id, kind: c.item.kind, title: c.item.title } });
    return 'checking';
  };
  try {
    const u = press(900, 'q1', callbackData((await card(e)).short, 'check_it'));
    failOnce(e, /^INSERT INTO events/, 1);
    await assert.rejects(hook(e, u), /D1 is busy/);
    await hook(e, u);
    assert.deepEqual((await events(e)).map(x => x.text.split('\n')[0]), ['first', 'second']);
    await finished(e);
    await hook(e, u);
    assert.equal((await events(e)).length, 2);
    assert.equal((await getItem(e.DB, OWNER, 'mail:1'))!.working, null, 'no job is left, so the card is not «working»');
  } finally { resetCards(); }
});

test('core:0006 runs over a queue that already holds repeated jobs, and jobs without an update are never merged', async () => {
  const db = makeDb(), job = { user_id: OWNER, session_id: 's', text: 'same', priority: 0, reply_to: 50 };
  await db.exec('DROP INDEX events_update_key; ALTER TABLE events DROP COLUMN update_key');
  await enqueue(db, job, 1); await enqueue(db, job, 1);
  assert.ok((await migrate(db, CORE_MIGRATIONS)).includes('core:0006_update_key'));
  await enqueue(db, job, 1);
  assert.deepEqual([await enqueue(db, { ...job, update_key: 'tg:1:1' }, 2), await enqueue(db, { ...job, update_key: 'tg:1:1' }, 3)], [4, 4]);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM events').first<{ n: number }>())!.n, 4);
});

const api = (e: Env, path: string, body: unknown) => app.fetch(new Request(`https://w.test${path}`, { method: 'POST', headers: { Authorization: 'Bearer k' }, body: JSON.stringify(body) }), e);
const now = async (e: Env, id = 'mail:1') => (await getItem(e.DB, OWNER, id))!;
const draft = { account: 'work', id: 'r-1', to: 'Ann <ann@example.com>', cc: '', subject: 'Re: date', body: 'Friday works.', more: 0, attachments: [], hash: 'a'.repeat(64) };

test('a tap delivered again after it was taken back changes nothing, and neither does an Undo delivered again', async () => {
  const e = env();
  await api(e, '/items', { id: 'mail:1', title: 'Renew the domain?', actions: ['done', 'snooze_1h'], payload: { meta: { do: 'Decide', answers: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }] } } });
  const it = await now(e), a = (n: number, of = it) => callbackData(it.short, `a${n}`, cardRev(of)), state = async () => { const i = await now(e); return [i.state, (i.payload as any).answer]; };
  const un = async () => callbackData(it.short, 'un', undoRev(await now(e))), yes = press(900, 'q1', a(0));
  await hook(e, yes);
  const undo = press(901, 'q2', await un());
  assert.deepEqual(await state(), ['done', 'yes']);
  await hook(e, undo);
  await hook(e, yes);
  assert.deepEqual(await state(), ['shown', undefined], 'the withdrawn answer does not come back');
  await hook(e, press(902, 'q3', a(1, await now(e))));
  await hook(e, undo);
  await hook(e, yes);
  assert.deepEqual(await state(), ['done', 'no'], 'the final answer stands');
  await hook(e, press(903, 'q4', await un()));
  const later = press(904, 'q5', callbackData(it.short, 'snooze_1h'));
  await hook(e, later);
  await e.DB.prepare("UPDATE items SET state = 'shown', snooze_until = NULL").run();   // it woke up
  await hook(e, later);
  assert.equal((await now(e)).state, 'shown', 'the plain buttons count once too');
});

test('a second press of an answer that arrives after the Undo, or after the card was reopened, answers nothing', async () => {
  const e = env(), post = (title: string) => api(e, '/items', { id: 'mail:1', title, actions: ['done'], payload: { meta: { do: 'Decide', answers: [{ label: 'Yes', value: 'yes' }] } } });
  const yes = async () => { const i = await now(e); return callbackData(i.short, 'a0', cardRev(i)); }, state = async () => (await now(e)).state;
  let id = 900;
  const tap = (data: string) => { id++; return hook(e, press(id, `q${id}`, data)); }, undo = async () => { const i = await now(e); await tap(callbackData(i.short, 'un', undoRev(i))); };
  await post('Renew the domain?');
  const old = await yes();
  await tap(old); await undo(); await tap(old);
  assert.equal(await state(), 'shown', 'the withdrawn answer does not come back');
  const second = await yes();
  await tap(second);
  assert.equal(await state(), 'done', 'the buttons the card has now work');
  await post('Delete the domain?'); await post('Renew the domain?');
  await tap(second);
  assert.equal(await state(), 'shown', 'the same question, asked again after another one');

  for (const data of [await yes(), callbackData((await now(e)).short, 'done')]) {   // the second press has read the open card and is about to write
    const batch = e.DB.batch.bind(e.DB);
    e.DB.batch = (async (l: never[]) => { e.DB.batch = batch as never; await tap(await yes()); await undo(); return batch(l); }) as never;
    await tap(data);
    assert.equal(await state(), 'shown');
  }
});

test('two deliveries of one answer at the same time, with an Undo between them, are one answer', async () => {
  const e = env();
  await api(e, '/items', { id: 'mail:1', title: 'Renew the domain?', payload: { meta: { do: 'Decide', answers: [{ label: 'Yes', value: 'yes' }] } } });
  const it = await now(e), yes = press(900, 'q1', callbackData(it.short, 'a0', cardRev(it))), batch = e.DB.batch.bind(e.DB);
  e.DB.batch = (async (l: never[]) => {   // the second delivery has read the open card and is about to write
    e.DB.batch = batch as never;
    await hook(e, yes); await hook(e, press(901, 'q2', callbackData(it.short, 'un', undoRev(await now(e)))));
    return batch(l);
  }) as never;
  await hook(e, yes);
  assert.equal((await now(e)).state, 'shown');
});

test('a correction of a draft stays a correction when its job is stored on the second delivery only', async () => {
  const run = async (between: (e: Env) => Promise<unknown>) => {
    const e = env(), u = msg(900, 50, 'make it shorter', { reply_to_message: { message_id: 7, date: 1, chat } });
    await card(e);
    assert.equal((await api(e, '/items/mail%3A1/draft', draft)).status, 200);
    failOnce(e, /^INSERT INTO events/);
    await assert.rejects(hook(e, u), /D1 is busy/);
    await between(e);
    await hook(e, u);
    return { events: (await events(e)).filter(x => x.text.includes('make it shorter')), working: (await now(e)).working };
  };
  for (const between of [async () => undefined, (e: Env) => hook(e, msg(901, 51, 'and add the date', { reply_to_message: { message_id: 7, date: 1, chat } }))]) {
    const r = await run(between);
    assert.deepEqual(r.events.map(x => [x.action, x.text.split('\n')[0]]), [['reply_fix', 'reply_fix']]);
    assert.ok(r.working);
  }
});

test('a send whose job is stored is never reported as not queued; one whose job is not there is', async () => {
  const ready = async () => {
    const e = env(), it = await card(e);
    await api(e, '/items/mail%3A1/draft', draft);
    await hook(e, press(900, 'q1', callbackData(it.short, 'send_draft')));
    return { e, yes: press(901, 'q2', callbackData(it.short, `sy_${confirmToken(await now(e))}`)) };
  };
  const send = async (e: Env) => (await e.DB.prepare('SELECT state FROM draft_sends').first<{ state: string }>())!.state;
  const phase = async (e: Env) => ((await now(e)).payload as any).draft_state.s;
  const insert = /^INSERT INTO events/, said = () => stub.calls.filter(c => c.method === 'answerCallbackQuery').at(-1)!.body.text;
  /** The insert goes through and its answer is lost. */
  const loseAnswer = (e: Env) => { const prepare = e.DB.prepare.bind(e.DB); let hit = false; e.DB.prepare = sql => !insert.test(sql) ? prepare(sql) : { bind: (...a: unknown[]) => ({ run: async () => { await prepare(sql).bind(...a).run(); hit = true; throw new Error('D1 is busy'); } }) } as never; return () => assert.ok(hit); };

  for (const [what, broken] of [
    ['the answer to the insert was lost', loseAnswer],
    ['the look at the other jobs of the card failed', (e: Env) => failOnce(e, /FROM events WHERE user_id = \? AND item_id/)],
  ] as const) {
    const { e, yes } = await ready();
    const happened = broken(e);
    assert.equal((await hook(e, yes)).status, 200, what);
    happened();
    assert.deepEqual([(await events(e)).map(x => x.action), await send(e), await phase(e), said()], [['send_draft'], 'queued', 'sending', 'sending'], what);
  }

  const lost = await ready();
  failOnce(lost.e, insert);
  await hook(lost.e, lost.yes);
  assert.deepEqual([(await events(lost.e)).length, await send(lost.e), await phase(lost.e), said()], [0, 'failed', 'failed', 'could not queue it']);

  const unknown = await ready(), prepare = unknown.e.DB.prepare.bind(unknown.e.DB);
  let down = false;
  unknown.e.DB.prepare = sql => { if (insert.test(sql)) down = true; if (down && /events/.test(sql)) throw new Error('D1 is busy'); return prepare(sql); };
  await hook(unknown.e, unknown.yes);
  unknown.e.DB.prepare = prepare;
  assert.deepEqual([await send(unknown.e), await phase(unknown.e)], ['queued', 'sending'], 'nobody can tell: no false failure, the hourly tick decides');
});

test('a deployment\'s own button that skips the job it has already done still gets the other one', async () => {
  for (const op of [false, true]) {
    const e = env(), did = new Set<string>();
    cards.onAction = async c => {
      for (const text of ['first', 'second']) if (!did.has(text)) {
        await c.enqueue!({ id: c.now, at: c.now, text: op ? `${text} at ${did.size}` : text, quoted: '', from: { id: OWNER, name: 'x' }, action: 'check_it', item: { id: c.item.id, kind: c.item.kind, title: c.item.title } }, op ? text : undefined);
        did.add(text);
      }
      return 'checking';
    };
    try {
      const u = press(900, 'q1', callbackData((await card(e)).short, 'check_it'));
      failOnce(e, /^INSERT INTO events/, 1);
      await assert.rejects(hook(e, u), /D1 is busy/);
      await hook(e, u);
      assert.deepEqual((await events(e)).map(x => x.text.split('\n')[0].split(' ')[0]), ['first', 'second'], `op ${op}`);
      did.clear();   // a delivery that does it all again
      await hook(e, u);
      assert.equal((await events(e)).length, 2, `op ${op}`);
    } finally { resetCards(); }
  }
});

test('core:0007 runs over a log that is already there, and the version before it can still write to the log', async () => {
  const db = makeDb(), line = "INSERT INTO item_log (user_id, item_id, at, to_state, by, note) VALUES (42, 'mail:1', 1, 'new', 'job', 'insert')";
  await db.exec('DROP INDEX item_log_update_key; ALTER TABLE item_log DROP COLUMN update_key');
  await db.prepare(line).run(); await db.prepare(line).run();
  assert.ok((await migrate(db, CORE_MIGRATIONS)).includes('core:0007_log_update_key'));
  await db.prepare(line).run();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM item_log').first<{ n: number }>())!.n, 3);
});
