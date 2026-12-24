// createApp({ extensions }): the whole worker as a library. The core's own src/index.ts is createApp({ extensions: [] }); a private layer calls it with its extensions
// and gets the same worker plus whatever they add (see extension.ts and docs/extending.md).
import { type Api, Bot, type Context, type Filter, webhookCallback } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import { configureCards, type CardConfig } from './cardconfig.ts';
import { itemsRoute } from './api.ts';
import { draftRoute, sendCap } from './drafts-api.ts';
import { handleCallback } from './callbacks.ts';
import { cardRev } from './grammar.ts';
import { cmdNew, cmdSessions, cmdStop, fetchable, filesOf, inbound, queueItemEvent, statusLine, stopDraft, switchTo } from './chat.ts';
import type { Env } from './env.ts';
import { type AppCtx, type Extension, type MessageCtx, type Route, validate } from './extension.ts';
import { hourly } from './hourly.ts';
import { CORE_MIGRATIONS, migrate } from './migrations.ts';
import { appRoute, authenticate, authenticateUser, WRITE_KEY, writeEnabled } from './miniapp/api.ts';
import { appAsset } from './miniapp/assets.ts';
import { replyEvent, type ItemEvent } from './replies.ts';
import { callbackData, setButtonOptions } from './render.ts';
import { getSetting, putSetting } from './settings.ts';
import { isQueuePath, sessionsRoute } from './sessions-api.ts';
import { getByMessage, getByShort, listItems } from './store.ts';
import { grammyTg } from './tg.ts';
import { ownerTz } from './tz.ts';
import { S, setStrings } from './strings.ts';
import { say, type SayBody } from './say.ts';
import { eventByUpdate, FORWARDED, setEventColumns, setQueueHooks, type QEvent } from './queue.ts';
import { reconcile } from './reconcile.ts';

const COMMANDS = [
  { command: 'new', description: 'new Claude session (until midnight)' },
  { command: 'sessions', description: 'my sessions, switch' },
  { command: 'stop', description: 'stop the current turn' },
  { command: 'open', description: 'open cards' },
  { command: 'later', description: 'snoozed cards' },
  { command: 'status', description: 'queue and usage limit' },
  { command: 'app', description: 'open the Mini App' },
  { command: 'help', description: 'what this bot does' },
];
const HELP = `Pult: Claude Code from your phone, on your own subscription.

Any message goes to Claude in the day's session. A reply to any bot message continues the session that message came from.
/new [title]: a fresh session until midnight. /sessions: list and switch. /stop: interrupt the current turn (as a reply: that session).
/open: open cards with buttons. /later: snoozed cards. /status: queue and usage-limit pause. /app: the Mini App. /appwrite on|off: let the app press card buttons.
Voice notes, photos, videos and files go to the session as files (up to 20 MB).`;

/** Compares SHA-256 digests of both sides with no early exit, so neither the length nor a matching prefix shows in the timing. */
export async function sameKey(given: string, want: string): Promise<boolean> {
  const h = async (x: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)));
  const [a, b] = await Promise.all([h(given), h(want)]);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

type MenuEntry = { command: string; description: string };
export interface AppOptions<X> {
  extensions?: Extension<X>[];
  /** The slash-command menu `/setup` registers. Gets the core's entries and the extensions' commands; default is both, in that order. Return what you want shown (a private layer hides /new, adds menu-only entries). */
  menu?: (core: MenuEntry[], ext: MenuEntry[]) => MenuEntry[];
  /** A persistent reply keyboard (rows of button texts) sent with /start, /help and /status. The taps arrive as plain messages: handle them in an extension's `ownerMessage`. */
  replyKeyboard?: string[][];
  /** The cron expression of the hourly sweep. When set, the core's sweep runs only on that trigger and extensions' `scheduled` still run on every one (check `ev.cron`). Default: sweep on every trigger. */
  hourlyCron?: string;
  /** Serves the Mini App page from your own assets: given the path (`/app/...`), return a Response or null to fall through to the core page. */
  /** Keeps a private bot's old URLs alive: a request path starting with a key is routed as if it started with the value (e.g. `{ '/owner/': '/x/family/owner/' }`), so scripts and devices that already call the old paths need no change. Longest key wins. */
  pathAliases?: Record<string, string>;
  /** The owner's zone when it is not a fixed variable (the Mac reports it, a stored row, a trip). Called once per request or tick; default: env.OWNER_TZ, else UTC. */
  ownerTz?: (env: Env & X) => Promise<string>;
  /** Lays live switches over the deploy-time environment once per request or tick (stored rows over variables). Return the env to use. */
  withEnv?: (env: Env & X) => Promise<Env & X>;
  /** The bot's own identity, so grammY does not call getMe on a cold start. */
  botInfo?: UserFromGetMe;
  /** What this deployment decides about its cards: groups, glyphs, the reply button's groups, extra rows, a last word on a render's ops, the daily cap. See cardconfig.ts. */
  cards?: Partial<CardConfig>;
  appAssets?: (path: string, env: Env & X) => Response | null | Promise<Response | null>; /** user-facing sentences in your language; keys you leave out stay English (core/strings.ts) */ strings?: Record<string, string> }
export interface App<X> {
  fetch(req: Request, env: Env & X): Promise<Response>;
  scheduled(e: ScheduledController, env: Env & X, ctx: ExecutionContext): Promise<void>;
}

/** What a /open or /later button carries after its action: it was drawn by a list whose numbers follow the text. Lists sent before that are still in chats, and their buttons end without it. */
const NUMBERED = '.n';
/** A button of such a list whose number stands next to another card in the text. Without the mark it proves nothing once a line has no button: every number after that line was shifted, also when two titles are the same. */
export function misnumbered(list: { text?: string; reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined, data: string, title: string, marked = false): boolean {
  const n = /^(?:✓|💤|Done) (\d+)$/.exec(list?.reply_markup?.inline_keyboard.flat().find(b => b.callback_data === data)?.text ?? '')?.[1];
  const line = n && list?.text?.split('\n').find(l => l.startsWith(`${n}. `)), one = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (!line) return false;
  const count = (xs: string[], re: RegExp) => xs.filter(x => re.test(x)).length;
  if (!marked && count(list!.reply_markup!.inline_keyboard.flat().map(b => b.text), /^(?:✓|Done) \d+$/) < count(list!.text!.split('\n'), /^\d+\. /)) return true;
  const said = one(line.slice(n.length + 2)), want = one(title.split('\n')[0]);
  return !(said.startsWith(want) && /^(?: · (?:waiting \d+ d|until .+))?$/.test(said.slice(want.length)));
}

export function createApp<X extends object = object>(opts: AppOptions<X> = {}): App<X> {
  const exts = opts.extensions ?? [];
  const kb = opts.replyKeyboard ? { reply_markup: { keyboard: opts.replyKeyboard.map(r => r.map(text => ({ text }))), resize_keyboard: true, is_persistent: true } } : undefined;
  validate(exts as Extension<never>[]);
  setStrings(opts.strings ?? {});
  if (opts.cards) configureCards(opts.cards);
  const tzOf = async (env: Env & X) => (opts.ownerTz ? await opts.ownerTz(env).catch(() => ownerTz(env)) : ownerTz(env));
  setEventColumns(Object.assign({}, ...exts.map(e => e.eventColumns ?? {})));
  setQueueHooks(exts.flatMap(e => (e.queue ? [e.queue] : [])));
  const migrations = [...CORE_MIGRATIONS, ...exts.flatMap(e => e.migrations ?? [])];
  const ready = new WeakMap<D1Database, Promise<string[]>>();   // once per isolate and database; a failed run is retried by the next request
  const ensure = (env: Env) => {
    let p = ready.get(env.DB);
    if (!p) { p = migrate(env.DB, migrations); ready.set(env.DB, p); p.catch(() => ready.delete(env.DB)); }
    return p;
  };
  const botOf = (env: Env) => new Bot(env.TELEGRAM_BOT_TOKEN, { ...(opts.botInfo ? { botInfo: opts.botInfo } : {}), ...(env.TELEGRAM_API_ROOT ? { client: { apiRoot: env.TELEGRAM_API_ROOT } } : {}) });
  const ctxOf = (env: Env & X, api: Api, now = Date.now(), tz = ownerTz(env)): AppCtx<X> => ({ env, db: env.DB, tg: grammyTg(api, env.RICH !== '0'), api, owner: Number(env.CHAT_ID), tz, now });
  const commands = exts.flatMap(e => e.commands ?? []);
  const callbacks = exts.flatMap(e => e.callbacks ?? []);
  const actions = Object.assign({}, ...exts.map(e => e.queueActions ?? {})) as Record<string, NonNullable<Extension<X>['queueActions']>[string]>;
  const help = [HELP, ...exts.map(e => e.help).filter(Boolean), ...commands.map(c => `/${c.name}: ${c.description}`)].join('\n');

  function handlers(b: Bot, env: Env & X, tz: string) {
    const owner = Number(env.CHAT_ID), tgOf = (api: Api) => grammyTg(api, env.RICH !== '0');
    // Telegram delivers an update again until it gets our 200. The key goes into the event, so a repeat finds its job. Both ids: after a quiet week the update ids restart at a random number.
    const updateKey = (ctx: Context, id: number | string) => `tg:${ctx.update.update_id}:${id}`;
    const queueCard = async (ctx: Context, e: ItemEvent, priority: number, now: number, key: string) => { if (await queueItemEvent(env.DB, owner, e, priority, tz, now, key)) await reconcile(env.DB, tgOf(ctx.api), owner, now, tz); };
    // The stop button on a streamed draft. Its update has no `from`; the chat is the owner's private chat or nothing happens.
    b.use(async (ctx, next) => {
      const g = (ctx.update as { stopped_message_generation?: { chat?: { id?: number }; draft_id?: number } }).stopped_message_generation;
      if (!g) return next();
      if (g.chat?.id === owner) {   // the line is said back silently: a tap on Stop should be answered
        const line = await stopDraft(env, owner, g.draft_id, Date.now(), tz).catch(() => '');
        if (line) await ctx.api.sendMessage(owner, line, { disable_notification: true }).catch(() => undefined);
      }
    });
    // An extension may fence updates off before anything else looks at them (business connections, bots, an experiment).
    b.use(async (ctx, next) => {
      for (const e of exts) if (e.fence && await Promise.resolve(e.fence(ctxOf(env, ctx.api, Date.now(), tz), ctx.update)).catch(err => { console.error(`extension ${e.name}: fence failed`, err); return false; })) return;
      await next();
    });
    // Only the owner reaches anything below: CHAT_ID is his private chat with the bot, and a private chat's id is its user's id.
    // Everyone else, groups, channels and other bots get no answer at all.
    b.use(async (ctx, next) => {
      if (!ctx.from || ctx.from.is_bot || ctx.from.id !== owner || ctx.chat?.id !== owner) {
        for (const e of exts) if (e.outsiders && await e.outsiders(ctxOf(env, ctx.api, Date.now(), tz), ctx.update).catch(err => { console.error(`extension ${e.name}: outsiders failed`, err); return false; })) return;
        return;
      }
      await next();
    });
    b.on('message:forward_origin', onMessage);   // before every command, an extension's included: a forwarded /appwrite is somebody else's text, not his order
    const runCommand = (c: NonNullable<Extension<X>['commands']>[number]) => async (ctx: Context) => {
      const base = ctxOf(env, ctx.api, Date.now(), tz);
      await c.run({ ...base, args: String(ctx.match ?? ''), replyToMessageId: ctx.message?.reply_to_message?.message_id,
        reply: async (text, markup) => { await ctx.reply(text, markup ? { reply_markup: markup as never } : undefined); } });
    };
    for (const c of commands.filter(c => c.override)) b.command(c.name, runCommand(c));   // before the core's own, so the first match wins
    b.command('start', ctx => ctx.reply(S.start, kb));
    b.command(['help', 'commands'], ctx => ctx.reply(help, kb));
    b.command('status', async ctx => { await ctx.reply(await statusLine(env, Date.now(), tz), kb); });
    b.command('new', async ctx => { await ctx.reply((await cmdNew(env, owner, String(ctx.match ?? ''), Date.now(), tz)).text); });
    b.command('sessions', async ctx => {
      const r = await cmdSessions(env, owner, Date.now(), tz);
      await ctx.reply(r.text, { reply_markup: { inline_keyboard: r.buttons.length ? [r.buttons] : [] } });
    });
    b.command('stop', async ctx => { await ctx.reply(await cmdStop(env, owner, ctx.message?.reply_to_message?.message_id, Date.now(), tz)); });
    b.command('app', async ctx => {
      const url = await getSetting(env.DB, 'app:url');
      if (!url) { await ctx.reply(S.appUnknown); return; }
      await ctx.reply(S.appBlurb, { reply_markup: { inline_keyboard: [[{ text: S.appOpen, web_app: { url: `${url}/app/` } }]] } });
    });
    b.command('appwrite', async ctx => {
      const arg = String(ctx.match ?? '').trim().toLowerCase();
      if (arg === 'on' || arg === 'off') await putSetting(env.DB, WRITE_KEY, arg === 'on' ? '1' : '0');
      await ctx.reply(`Mini App write-back is ${(await writeEnabled(env.DB)) ? 'on' : 'off'}. /appwrite on|off`);
    });
    // Open and snoozed decisions straight from the store; the buttons act on the same items as their own messages.
    const list = (state: 'open' | 'snoozed') => async (ctx: Context) => {
      const now = Date.now();
      const items = (await listItems(env.DB, owner, { state, kind: 'decision' })).filter(i => state === 'open' ? i.state !== 'snoozed' : true).slice(0, 8);
      if (!items.length) { await ctx.reply(state === 'open' ? S.noOpen : S.nothingSnoozed); return; }
      const line = (i: (typeof items)[number], n: number) => `${n + 1}. ${i.title}` + (state === 'snoozed' ? ` · until ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(i.snooze_until ?? 0)}`
        : Math.floor((now - i.first_seen) / 86400e3) >= 1 ? ` · waiting ${Math.floor((now - i.first_seen) / 86400e3)} d` : '');
      const rows = items.flatMap((i, n) => !i.actions.includes('done') ? [] : [state === 'open'   // numbered as in the text: a card without Done leaves a gap
        ? [{ text: `✓ ${n + 1}`, callback_data: callbackData(i.short, 'done', cardRev(i)) + NUMBERED }, ...(i.actions.includes('snooze_tomorrow') ? [{ text: `💤 ${n + 1}`, callback_data: callbackData(i.short, 'snooze_tomorrow', cardRev(i)) + NUMBERED }] : [])]
        : [{ text: `Done ${n + 1}`, callback_data: callbackData(i.short, 'done', cardRev(i)) + NUMBERED }]]);
      await ctx.reply(items.map(line).join('\n'), { reply_markup: { inline_keyboard: rows } });
    };
    b.command('open', list('open'));
    b.command('later', list('snoozed'));
    for (const c of commands.filter(c => !c.override)) b.command(c.name, runCommand(c));   // extension commands: same owner gate, run with the core's context
    b.on('callback_query:data', async ctx => {
      const now = Date.now(), data = ctx.callbackQuery.data;
      if (data.startsWith('sw:')) { await ctx.answerCallbackQuery({ text: await switchTo(env, owner, data.slice(3), now, tz) }); return; }
      const ext = callbacks.find(c => data.startsWith(c.prefix));
      if (ext) {
        const answer = async (text: string) => { await ctx.answerCallbackQuery({ text }).catch(() => undefined); };
        try { await ext.run({ ...ctxOf(env, ctx.api, now, tz), data: data.slice(ext.prefix.length), queryId: ctx.callbackQuery.id, fromId: ctx.from.id, messageId: ctx.callbackQuery.message?.message_id, answer }); }
        catch (e) { console.error(`callback ${ext.prefix} failed`, e); await answer(S.callbackFailed); }
        return;
      }
      const pressed = await getByShort(env.DB, owner, data.split(':')[1] ?? ''), msg = ctx.callbackQuery.message, marked = data.endsWith(NUMBERED);
      // Telegram no longer shows us an old message (date 0): only the card's own message proves that the button is not a shifted one of an old list
      const unseen = msg?.date === 0 && !marked && /:(?:done|snooze_tomorrow)$/.test(data) && (await getByMessage(env.DB, owner, msg.message_id))?.id !== pressed?.id;
      if (pressed && (unseen || misnumbered(msg as never, data, pressed.title, marked))) { await ctx.answerCallbackQuery({ text: S.tap_outdated }).catch(() => undefined); return; }
      const key = updateKey(ctx, ctx.callbackQuery.id);
      await handleCallback(env.DB, tgOf(ctx.api), owner, { fromId: ctx.from.id, data: marked ? data.slice(0, -NUMBERED.length) : data, queryId: ctx.callbackQuery.id, name: ctx.from.first_name },
        now, tz, undefined, async (e, op) => { await queueCard(ctx, e, 1, now, op ? `${key}:${op}` : key); }, { sendCap: sendCap(env), updateKey: key });
    });
    // His message is a turn in a session (reply > the target he chose today > the day's main), queued for the runner.
    b.on('message', onMessage);
    async function onMessage(ctx: Filter<Context, 'message'>): Promise<void> {
      const m = ctx.message, now = Date.now();
      if (ctx.chat.type !== 'private') return;
      const msgCtx: MessageCtx<X> = { ...ctxOf(env, ctx.api, now, tz), message: m, text: m.text ?? m.caption ?? '', forwarded: !!m.forward_origin, replyToMessageId: m.reply_to_message?.message_id,
        reply: async (text, o) => (await ctx.reply(text, { ...(o?.markup ? { reply_markup: o.markup as never } : {}), ...(o?.silent ? { disable_notification: true } : {}), ...(o?.replyTo === null ? {} : { reply_parameters: { message_id: o?.replyTo ?? m.message_id, allow_sending_without_reply: true } }) }).catch(() => undefined))?.message_id,
        react: async emoji => { await ctx.react(emoji as never).catch(() => undefined); } };
      const key = updateKey(ctx, m.message_id), queued = await eventByUpdate(env.DB, key);   // delivered again after its event was stored: only what is left is done, the extensions and the card have had it
      if (!queued) for (const e of exts) if (e.ownerMessage && await e.ownerMessage(msgCtx).catch(err => { console.error(`extension ${e.name}: ownerMessage failed`, err); return false; })) return;
      const { files, unsupported } = filesOf(m as never);
      const text = (m.forward_origin ? `${FORWARDED} ` : '') + (m.text ?? m.caption ?? '');
      if (!text && !files.length && !unsupported.length) return;
      const r = m.forward_origin ? undefined : m.reply_to_message;   // somebody else's words are never the owner's reply
      // a forwarded message ran on its own, outside the session: a reply that says what to do with it brings its files along
      if (r?.forward_origin) files.push(...filesOf(r as never).files);
      // a reply to a card keeps its own flow (card context from the store, "working"), and the turn runs in the day's session
      let viaItem: ItemEvent | null = null;
      const got = fetchable(files, unsupported);
      try { if (r && !queued && (text || got.files.length)) viaItem = await replyEvent(env.DB, tgOf(ctx.api), { userId: owner, name: m.from.first_name, messageId: r.message_id, text, files: got.files, eventId: m.message_id, updateKey: key }, now, tz); }
      catch (e) {   // it may be a reply to a card: say so and queue nothing, a chat turn has more rights than a card's job
        console.error('reply lookup failed', e);
        await ctx.reply(S.queue_failed, { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } }).catch(() => undefined);
        return;
      }
      if (viaItem) await queueCard(ctx, viaItem, 0, now, key);
      const o = viaItem || queued?.item_id ? null : await inbound(env, { userId: owner, messageId: m.message_id, text, replyTo: r?.message_id, quoted: r ? (r.text ?? r.caption ?? '') : '', files, unsupported, updateKey: key, queued }, now, tz);
      await ctx.react('👀').catch(() => undefined);
      const lines = [...(o?.refusals ?? (viaItem ? got.refusals : [])), ...(o?.pauseLine ? [o.pauseLine] : [])];
      if (lines.length) await ctx.reply(lines.join('\n'), { reply_parameters: { message_id: m.message_id } }).catch(() => undefined);
    }
  }

  const onAckOf = (ctx: AppCtx<X>) => async (ev: QEvent, ack: Parameters<NonNullable<NonNullable<Extension<X>['queueActions']>[string]['onAck']>>[2]) => {
    await actions[ev.action]?.onAck?.(ctx, ev, ack);
  };

  async function extRoute(req: Request, u: URL, env: Env & X, ctx: AppCtx<X>): Promise<Response | null> {
    const m = /^\/x\/([a-z][a-z0-9_]{1,15})(\/.*)?$/.exec(u.pathname);
    if (!m) return null;
    const ext = exts.find(e => e.name === m[1]), sub = m[2] ?? '/';
    let hit: { r: Route<X>; params: string[] } | undefined;
    for (const r of ext?.routes ?? []) {
      if (r.method !== req.method) continue;
      if (typeof r.path === 'string') { if (r.path === sub) { hit = { r, params: [] }; break; } }
      else { const x = r.path.exec(sub); if (x) { hit = { r, params: x.slice(1) }; break; } }
    }
    if (!hit) return new Response('not found', { status: 404 });
    const auth = hit.r.auth ?? 'key';
    if (auth === 'key') {
      const key = /^Bearer (.+)$/.exec(req.headers.get('Authorization') ?? '')?.[1] ?? '';
      if (!(env.RUN_KEY && await sameKey(key, env.RUN_KEY))) return new Response('no', { status: 403 });
    }
    let user: { id: number } | undefined;
    if (auth === 'tma' || auth === 'tma_user') {
      const who = auth === 'tma' ? await authenticate(req, ctx) : await authenticateUser(req, ctx);
      if (who instanceof Response) return who;
      user = { id: who.user.id };
    }
    return hit.r.handler(req, { ...ctx, url: u, params: hit.params, ...(user ? { user } : {}) });
  }

  return {
    async scheduled(ev, rawEnv, execCtx) {
      execCtx.waitUntil((async () => {
        const env = opts.withEnv ? await opts.withEnv(rawEnv) : rawEnv;
        await ensure(env);
        const api = botOf(env).api, ctx = ctxOf(env, api, Date.now(), await tzOf(env));
        if (!opts.hourlyCron || ev.cron === opts.hourlyCron) await hourly(env, ctx.tg, ctx.tz).catch(err => console.error('hourly sweep failed', err));
        for (const e of exts) if (e.scheduled) await e.scheduled(ctx, ev).catch(err => console.error(`extension ${e.name}: scheduled failed`, err));
      })().catch(err => console.error('scheduled failed', err)));
    },
    async fetch(req, rawEnv) {
      const u = new URL(req.url);
      const alias = Object.keys(opts.pathAliases ?? {}).filter(k => u.pathname.startsWith(k)).sort((a, b) => b.length - a.length)[0];
      if (alias) u.pathname = opts.pathAliases![alias] + u.pathname.slice(alias.length);
      setButtonOptions(rawEnv);
      const own = req.method === 'GET' && u.pathname.startsWith('/app') && opts.appAssets ? await opts.appAssets(u.pathname, rawEnv) : null;
      const asset = own ?? (req.method === 'GET' ? appAsset(u.pathname) : null);
      if (asset) return asset;
      if (u.pathname === '/tg' && req.method === 'POST' && !rawEnv.TG_SECRET) return new Response('webhook secret not configured', { status: 503 });   // fail closed: an empty secret would mean no verification
      const env = opts.withEnv ? await opts.withEnv(rawEnv) : rawEnv;
      await ensure(env);
      const tz = await tzOf(env);
      if (u.pathname === '/tg' && req.method === 'POST') {
        const b = botOf(env);
        handlers(b, env, tz);
        return webhookCallback(b, 'cloudflare-mod', { secretToken: env.TG_SECRET })(req);
      }
      const api = botOf(env).api, ctx = ctxOf(env, api, Date.now(), tz);
      const app = await appRoute(req, u, ctx, exts);   // the Mini App API: its own auth (initData), not the key
      if (app) return app;
      const ex = await extRoute(req, u, env, ctx);
      if (ex) return ex;
      for (const e of exts) { const k = e.keyed ? await e.keyed(req, ctx).catch(err => { console.error(`extension ${e.name}: keyed failed`, err); return null; }) : null; if (k) return k; }
      // everything else wants the key, in the header only: a key in a URL lands in logs and history
      const key = /^Bearer (.+)$/.exec(req.headers.get('Authorization') ?? '')?.[1] ?? '';
      const isRunner = !!env.RUNNER_KEY && isQueuePath(u.pathname) && await sameKey(key, env.RUNNER_KEY);   // RUNNER_KEY opens the queue routes and nothing else
      if (!isRunner && !(env.RUN_KEY && await sameKey(key, env.RUN_KEY))) return new Response('no', { status: 403 });
      const root = env.TELEGRAM_API_ROOT ?? 'https://api.telegram.org';
      if (isQueuePath(u.pathname)) {
        const r = await sessionsRoute(req, u, env, { tg: ctx.tg, tz: ctx.tz, onAck: onAckOf(ctx), files: { getFile: id => api.getFile(id), download: path => fetch(`${root}/file/bot${env.TELEGRAM_BOT_TOKEN}/${path}`) } });
        if (r) return r;
      }
      if (req.method === 'POST' && u.pathname === '/say') return say((await req.json().catch(() => null)) as SayBody | null, ctx, exts.flatMap(e => (e.say ? [e.say] : [])), kb?.reply_markup);
      if (u.pathname.startsWith('/owner/draft-send') || /^\/items\/[^/]+\/(draft|reply-draft)$/.test(u.pathname)) { const r = await draftRoute(req, u, env, ctx.tg, ctx.tz); if (r) return r; }
      if (u.pathname.startsWith('/items')) {
        const r = await itemsRoute(req, u, env, ctx.tg, ctx.tz);
        if (r) return r;
      }
      if (u.pathname === '/setup') {   // once after deploy: the command menu, the webhook (same secret the worker checks), the Mini App menu button
        const extMenu = commands.map(c => ({ command: c.name, description: c.description.slice(0, 256) })), overridden = new Set(commands.filter(c => c.override).map(c => c.name));
        await api.setMyCommands(opts.menu ? opts.menu(COMMANDS, extMenu) : [...COMMANDS.filter(c => !overridden.has(c.command)), ...extMenu]);
        await api.setWebhook(`${u.origin}/tg`, { secret_token: env.TG_SECRET, allowed_updates: ['message', 'callback_query', 'stopped_message_generation'] });
        await putSetting(env.DB, 'app:url', u.origin);
        await api.setChatMenuButton({ chat_id: Number(env.CHAT_ID), menu_button: { type: 'web_app', text: S.menuTitle, web_app: { url: `${u.origin}/app/` } } }).catch(() => undefined);
        return Response.json({ ok: true, migrations: migrations.map(m => m.id) });
      }
      return new Response('not found', { status: 404 });
    },
  };
}
