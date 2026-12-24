import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIncoming } from './api.ts';
import { getByShort, getItem, itemLog, listItems, renderable, upsertItem } from './store.ts';
import { makeDb } from './testkit.ts';

// Spec control-bot-core: no query returns another user's rows, even for the same item id.
test('two users with the same item id never see each other\'s rows', async () => {
  const db = makeDb(), A = 42, B = 77, NOW = 1_700_000_000_000;
  const a = await parseIncoming({ id: 'mail:1', title: 'A owns this' }, A) as never as { short: string };
  const b = await parseIncoming({ id: 'mail:1', title: 'B owns this' }, B) as never as { short: string };
  await upsertItem(db, A, a as never, NOW);
  await upsertItem(db, B, b as never, NOW);
  assert.equal((await getItem(db, A, 'mail:1'))?.title, 'A owns this');
  assert.equal((await getItem(db, B, 'mail:1'))?.title, 'B owns this');
  assert.deepEqual((await listItems(db, A, {})).map((i) => i.title), ['A owns this']);
  assert.deepEqual((await renderable(db, B)).map((i) => i.title), ['B owns this']);
  assert.equal((await getByShort(db, A, a.short))?.title, 'A owns this');
  assert.equal((await getByShort(db, B, b.short))?.title, 'B owns this');
  assert.deepEqual([await getByShort(db, A, b.short), await getByShort(db, B, a.short)], [null, null], 'the short id is a hash of owner and id, so only the other one\'s id shows that the query looks at the owner');
  assert.equal((await itemLog(db, A, 'mail:1')).length, 1);
  assert.equal(await getItem(db, 99, 'mail:1'), null);
});
