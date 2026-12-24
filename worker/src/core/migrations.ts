// Schema migrations. Core ones live here; an extension brings its own (ids prefixed `<extension>:`), applied after the core ones.
// A migration is a list of statements run in ONE D1 batch together with the bookkeeping row, so it lands whole or not at all,
// and two isolates racing on a cold start cannot both apply it (the loser's batch fails on the primary key and is read as "already applied").
import { SCHEMA_0001 } from './schema.gen.ts';

/** `addColumns` is the idempotent ALTER: each column is added only when the table lacks it (a database that already has it, say the live one of a private bot, is left alone). Runs before `sql`. */
export interface AddColumn { table: string; column: string; ddl: string }
export interface Migration { id: string; sql?: string | string[]; addColumns?: AddColumn[] }

export const CORE_MIGRATIONS: Migration[] = [
  { id: 'core:0001_init', sql: SCHEMA_0001 },
  { id: 'core:0002_cards', addColumns: [
    { table: 'items', column: 'origin_user', ddl: 'INTEGER' }, { table: 'items', column: 'bumped_at', ddl: 'INTEGER' },
    { table: 'items', column: 'held', ddl: 'INTEGER NOT NULL DEFAULT 0' }, { table: 'items', column: 'folded_at', ddl: 'INTEGER' },
  ], sql: [   // card hygiene and ring columns (a live database already has them), the send-on-confirm table
    `CREATE TABLE IF NOT EXISTS draft_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, item_id TEXT NOT NULL, account TEXT NOT NULL, draft_id TEXT NOT NULL, hash TEXT NOT NULL,
      to_addr TEXT NOT NULL, cc TEXT, subject TEXT, state TEXT NOT NULL, reason TEXT, gmail_id TEXT, event_id INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sent_at INTEGER, UNIQUE (draft_id, hash))`,
    'CREATE INDEX IF NOT EXISTS draft_sends_day ON draft_sends (created_at)',
    'CREATE INDEX IF NOT EXISTS items_kind_first_seen ON items (kind, first_seen)',
  ] },
  // Who holds a lease and since when: the slots of an extension and the heartbeat ceiling need them. Both exist already on a database that grew them elsewhere.
  { id: 'core:0003_lease_columns', addColumns: [{ table: 'events', column: 'lease_started', ddl: 'INTEGER' }, { table: 'events', column: 'leased_by', ddl: 'TEXT' }] },
  // Every message a card was ever shown as: a card sent again gets a new message, and a reply to the old one is still a reply to that card.
  // Filled from what a database already knows: the current messages, and the log line of each first send.
  { id: 'core:0004_item_msgs', sql: [
    'CREATE TABLE IF NOT EXISTS item_msgs (user_id INTEGER NOT NULL, tg_message_id INTEGER NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (user_id, tg_message_id))',
    'INSERT OR IGNORE INTO item_msgs (user_id, tg_message_id, item_id) SELECT user_id, tg_message_id, id FROM items WHERE tg_message_id IS NOT NULL',
    "INSERT OR IGNORE INTO item_msgs (user_id, tg_message_id, item_id) SELECT user_id, CAST(substr(note, 9) AS INTEGER), item_id FROM item_log WHERE by = 'bot' AND note GLOB 'message [0-9]*' ORDER BY n DESC",
  ] },
  // The task of the mail that was approved: the card may carry another draft by the time the runner reports. NULL on a row from before this column.
  { id: 'core:0005_send_task', addColumns: [{ table: 'draft_sends', column: 'task', ddl: 'TEXT' }] },
  // The Telegram update an event came from: a redelivered update finds its event instead of queueing a second one. NULL on every older row and on jobs that come from no update, and the index leaves those out.
  { id: 'core:0006_update_key', addColumns: [{ table: 'events', column: 'update_key', ddl: 'TEXT' }],
    sql: ['CREATE UNIQUE INDEX IF NOT EXISTS events_update_key ON events (update_key) WHERE update_key IS NOT NULL'] },
  // The Telegram update a tap came from, on the log line of the change it made: the same tap delivered again after an Undo changes nothing. NULL on every older line and on changes that come from no update.
  { id: 'core:0007_log_update_key', addColumns: [{ table: 'item_log', column: 'update_key', ddl: 'TEXT' }],
    sql: ['CREATE UNIQUE INDEX IF NOT EXISTS item_log_update_key ON item_log (update_key) WHERE update_key IS NOT NULL'] },
  // `items.gen`: which asking of the question this is; an Undo and a reopen start the next one, and a button of an earlier one no longer answers. `msg_claimed_at`, `msg_before`: since when a message of the card is being
  // sent and what the card showed before, so a claim whose worker died runs out. `draft_sends.lease_id`: the run that got the permission to send; '' = one that did not say, also every earlier attempt whose end nobody knows.
  { id: 'core:0008_claims', addColumns: [{ table: 'items', column: 'gen', ddl: 'INTEGER NOT NULL DEFAULT 0' }, { table: 'items', column: 'msg_claimed_at', ddl: 'INTEGER' }, { table: 'items', column: 'msg_before', ddl: 'TEXT' },
    { table: 'draft_sends', column: 'lease_id', ddl: 'TEXT' }],
    sql: ["UPDATE draft_sends SET lease_id = '' WHERE state IN ('sending','failed') AND lease_id IS NULL"] },
  // `item_rev`: the revision of the card a job was queued for, an old job never closes the content that replaced it; NULL on every older row. `settle`: what the finished job says about its card, until the card has been told.
  { id: 'core:0009_item_rev', addColumns: [{ table: 'events', column: 'item_rev', ddl: 'TEXT' }, { table: 'events', column: 'settle', ddl: 'TEXT' }] },
  // Later core changes are appended here as `core:NNNN_name`, additive only, and never edit an entry that has shipped.
];

/** Splits a plain SQL string on statement boundaries. No triggers or semicolons inside string literals: give those as an array. */
export const statements = (m: Migration): string[] =>
  !m.sql ? [] : Array.isArray(m.sql) ? m.sql : m.sql.split('\n').filter(l => !/^\s*--/.test(l)).join('\n').split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);

export async function migrate(db: D1Database, list: Migration[]): Promise<string[]> {
  await db.prepare('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)').run();
  const done = new Set(((await db.prepare('SELECT id FROM _migrations').all<{ id: string }>()).results).map(r => r.id));
  const applied: string[] = [];
  for (const m of list) {
    if (done.has(m.id)) continue;
    try {
      const alters: string[] = [];
      for (const a of m.addColumns ?? []) {
        if (!/^[a-z_]+$/.test(a.table) || !/^[a-z_]+$/.test(a.column)) throw new Error(`migration ${m.id}: bad table or column name`);
        const have = (await db.prepare(`SELECT 1 AS x FROM pragma_table_info('${a.table}') WHERE name = ?`).bind(a.column).first());
        if (!have) alters.push(`ALTER TABLE ${a.table} ADD COLUMN ${a.column} ${a.ddl}`);
      }
      await db.batch([...alters.map(s => db.prepare(s)), ...statements(m).map(s => db.prepare(s)), db.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').bind(m.id, Date.now())]);
      applied.push(m.id);
    } catch (e) {
      if (await db.prepare('SELECT 1 AS x FROM _migrations WHERE id = ?').bind(m.id).first()) continue;   // another isolate got there first
      throw new Error(`migration ${m.id} failed: ${String((e as Error).message ?? e)}`);
    }
  }
  return applied;
}
