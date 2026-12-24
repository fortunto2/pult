# Changelog

Semantic versions. A core change is made here first; a private layer bumps its submodule to the tag. The extension API (`worker/src/lib.ts`, `pult.actions`, `pult.plugins`) follows semver: a breaking change to a hook is a major version. Anything under `worker/src/core/` that `lib.ts` does not export is internal and may change in a minor release.

## Unreleased

- The pre-commit hook scans what the commit records. `check-public.sh --staged` reads the index (its `scrub-allow.txt` included), so a private value that was staged and then removed from the working copy only is refused. `--history` looks for your personal patterns in every patch, not only in messages, so `make release` can now stop on a value an older commit carried. A file or pattern that cannot be read is exit 2, never «clean». Binary files (a NUL, bytes that are not UTF-8) are read too, in the index, the working tree and the history; each match in them is judged on its own.
- A forwarded message is data, not an instruction of the owner. It used to run as an ordinary chat turn (or reach the live terminal session as «the owner's own message»). Now `session-run` gives it one fresh turn in the restricted `draft` workflow, the whole message quoted, and answers with what it is and what it asks for; the live channel never gets it, and it never counts as a reply to a card. To have something done, reply to the forwarded message: that is a normal turn with the message quoted and its files attached. The mark is the `[forwarded]` the worker already wrote, so rows queued before the update are covered, and worker and runner can be updated in any order. New string `run.forwarded_task`.
- A reply to a card never turns into a chat turn. When the card lookup or its transition failed, the reply was queued as an ordinary message, with the rights of the chat workflow; now the owner reads «could not queue it» and nothing runs. A reply to an older message of a card that was sent again counts as a reply to that card: `core:0004_item_msgs` (additive, filled from `items` and `item_log`) keeps every message a card was shown as.
- `PULT_DENY_FILE` and a plugin's `wall()` now cover everything the Mac sends. Before, `--why`, `--copy`, `--fix`, a reply draft, a detail, a roll-up heading and every Claude answer went out unchecked. Now `bot-item` and `bot-say` check the final request body (a plugin's changes and commands included), and `session-run` and `tg-channel` leave matching lines out of answers and live lines, with a line saying how many. A permission prompt that matches is not relayed: it is answered in the terminal. A filter that cannot be loaded, or holds a line that is not a regex, sends nothing. Without a deny file or a `wall()` nothing changes. New strings `run.wall_dropped`, `run.wall_missing`, `channel.approve_hidden`.
- The quoted card in a restricted job is a closed block again: `session-run` removed every end marker from the prompt, the worker's own included, so the lines after the card read as part of it. An end marker inside the quoted text is replaced with `[marker removed]` on both sides; cutting it out let two halves join into a new one.
- An answer button and a custom button act only on the card they were drawn for. Both are positions in a list (`a0`, `c1`), so after the list changed an older keyboard could record the opposite answer or run another instruction. Their `callback_data` now carries a revision (`v1:<short>:<rev>:a0`, 31 bytes; `callbackData` takes it as an optional third argument), checked on the press and again in the write; a mismatch says «these buttons are out of date» and the card is edited with its current buttons. A button from before the update: an answer is refused the same way, a custom one still works on a card whose content never changed. The Mini App sends the revision of the card it shows (`rev` in the overview); a page that sends none works as before. New string `tap_outdated`.
- A mail is sent only after the confirm question has shown it whole. A long card with a long draft was cut at 4,000 characters while Send and «Yes, send» stayed active. Now the card's own text gives way to the mail («card text hidden»); a draft that still does not fit has no Send button and says so; and «Yes, send» counts only while the message in the chat shows this very question (`rendered_hash`), so a Yes under an edit that failed, or drawn by the version before the update, first shows the card again. A mail the runner splits over several messages (`more`) works as before. New strings `send_too_long`, `card_text_hidden`.
- A send belongs to its owner, account, provider draft and content. The lookup used the provider's draft id and the content hash only, so a confirm in one account could queue another account's failed send, or read its successful one as «already sent». A retry also takes over the card and recipient fields of the card it was confirmed on. No schema change: `draft_sends` keeps its rows and ids.
- The result of a send belongs to the draft that was approved. When a job put another draft on the card while the first was being sent, the finished send marked the new, unsent one as sent and closed the card. Now `finishSend` compares account, draft id and content: another mail stays open with «an earlier draft of this card was already sent at … to …», an open confirm question goes back to the plain card, and a failure of the earlier mail is only logged. `GET /owner/draft-send/<id>` returns the task that was approved with that mail: `core:0005_send_task` adds `draft_sends.task` (additive, NULL on older rows, which fall back to the card when it still carries the same draft). New string `sent_other`.
- `/open` and `/later` number the buttons like the text. A card without a Done button shifted the numbers of the buttons after it, so «✓ 1» closed card 2. The buttons of a new list end with `.n` (`v1:<short>:done.n`). One without it, from a list already in the chat, is refused as out of date when a line of that list has no button, when its line names another card, or when Telegram no longer shows us the message (then `v1:<short>:done` and `:snooze_tomorrow` count only from the card's own message, an extension's included); send `/open` again.
- A hard deadline (`hard_due`) holds on every snooze. Only the «Later» menu checked it; `/open`, the Mini App and an older card's snooze button could put a card off past its last day. The check is in the state machine now, so `applyAction` returns null for such a snooze too; the owner reads which date is in the way. «Tomorrow» of those buttons is 08:00 local: unless pressed on a quarter of an hour it used to mean «in 24 hours».
- A snooze button with a day on it means that day. Every button of the «Later» menu sent a code (`d1`) that was read again on the press, so after midnight «Fri» snoozed until Saturday, and «Mon» pressed early on Monday until the next one. The date is in the button now (`v1:<short>:d1_20261120`); one whose morning has passed says so and shows the menu again. «Tomorrow» and «This evening» hold only on the day they were drawn; the next day they open the menu again. A day button drawn before the update opens the menu with fresh dates instead of guessing; so does an old «Mon», «Tomorrow» or «This evening», unless it has meant the same moment ever since the card was created.
- A Telegram update delivered twice is one job. Telegram sends an update again when the worker's answer was lost or late, and the second delivery queued the same message, card reply or button again, so both ran. The event now carries the update it came from (`core:0006_update_key`: `events.update_key`, NULL on older rows, with a unique index that skips NULL), and a repeat finds it: no second job, the message stays in the session of the first, the card is not marked «working» again. An update that failed before its job was stored is still worked through by the next delivery. That includes a custom button and the reply button: the press used to mark the card «working» first, so when storing the job failed the next delivery took it for a second tap, answered «already running», and nothing ran. The card's log line now names the press that made the mark (`button c1: … [tg:…]`; `applyWork` takes it as an optional last argument), and that press goes through. The reply button no longer answers «could not queue it» over a card that stayed «working» without a job. `enqueue` takes an optional `update_key` for an extension's own jobs. Without one nothing changes.
- A resumed turn that failed is not run again, because it may have done its work. Any failure of a resume within two minutes used to be read as «the old session is gone», and the prompt ran a second time in a fresh session, also after files had been edited or a command had run. Now a fresh session starts only when Claude Code says there is nothing to resume (`startup_failure_reason`, «No conversation found», «Failed to resume session») and the assistant had not said or done anything; every other failure is reported, and the session keeps its context for the next message. The runner also reads Claude's output to its end instead of waiting 0.1 s, so an answer is not lost on a busy Mac. New string `run.no_result`.
- «Yes, send» answers only the question it was drawn for. The button carried the start of the content hash, and that hash leaves out the account and the provider's draft id, so a Yes of an earlier question could send another account's draft with the same content, or a mail asked about again after Cancel. It now carries a token (`v1:<short>:sy_<14 hex>`, 31 bytes) of the account, draft id, content and the moment the question was asked. A Yes from before the update never sends: the press shows the open question again with a button that works.
- «Later» and «← Back» no longer put a new question's answers under the old text. When a job replaced a card and Telegram refused the edit, the chat kept the old question while Back restored the keyboard of the new one, so a Yes was recorded for a question nobody had seen. Now a press on such a message says «these buttons are out of date» and the whole message is shown again.
- A job that re-posts a card never moves an answer onto another question. It read the open card, the owner answered, and the job then wrote the new question over it, which stayed closed with the old answer. `upsertItem` now writes only over the card as it read it (state, content, payload) and reads it again otherwise: a new question is asked as a new one, and an answered one keeps its own answers. A mail draft attached in the same moment is no longer lost. A card that changes on every one of five tries is an error instead of a silent «update».
- Undo takes the answer back everywhere. The reopened card kept `answer` and `answer_label` in its payload, and `recentTaps` returned the withdrawn answer next to the final one. Both fields are cleared now, and `recentTaps` leaves out an answer, a drop or a snooze that was undone.
- A mail that went out always closes its card. The send was recorded first and the card settled after it, so a worker that stopped in between, or lost its writes to another job, left the card on «Sending…» with no buttons, and a repeated report returned early. Now the repeated report closes it with the time the mail went out, and so does the hourly tick when nobody reports again. A recorded send is still never downgraded, whatever the later report says.
- A forwarded message reaches no command. Commands were looked at first, so forwarding a text that begins with `/appwrite on`, `/stop` or an extension's command ran it as the owner's order. A forward now goes past every command, core, extension or override, and gets its restricted run like any other. For an extension: `ownerMessage` now also receives forwards whose text starts with a slash, with `forwarded: true`.
- A plugin's `chat_answer` that removes every line is obeyed. It returned `""`, `session-run` took that for «no opinion» and sent the original answer with everything the plugin had just removed. Only `None` keeps the text now, as documented; for `""` the owner reads «(empty answer)».
- `check-public.sh` judges each e-mail address on its own. A fine one (`example.com`, a noreply) excused its whole line, so a private address or a token next to it passed the pre-commit hook, the tree scan and `--history`. `make release` can now stop on such a line in an older commit. The account id in GitHub's own noreply address (`<id>+<login>@users.noreply.github.com`) is still fine in the history.
- `check-public.sh` refuses (exit 2) when your personal pattern list is there and cannot be read: no permission, a dangling link, a directory. It used to print an error and go on to «clean» with the generic rules only. No list at all is still a warning.
- `check-public.sh --staged` reads the raw blobs of the index. It checked them out, which runs the smudge filters of `.gitattributes`, so a value such a filter masks was hidden from the hook and recorded by the commit.
- Every step of a send is one write from the exact state it was decided on. A Cancel written between the read and the write of a «Yes, send» answered «cancelled» and the mail went out all the same; now the open question is used up and the send row made in one batch, and whoever is second reads what happened. The hourly tick, or a late failure report, could write «failed» over a send recorded as sent a moment before, which then could be sent again: `sent` is final in the SQL itself, and the tick's guess counts only for the send as it saw it. A send whose job was stored is no longer reported as «could not queue it» when something after the insert failed. Notes, reply texts and flags of a card are written key by key, so they cannot bring an answered question back.
- A tap counts once, also after an Undo. When the worker's answer was lost, Telegram delivered the press again, and a withdrawn «Yes» came back, or an old Undo removed the answer given after it. The update is stored with the change in one batch (`core:0007_log_update_key`: `item_log.update_key`, NULL on older lines, with a unique index that skips NULL), and an Undo carries the closing tap it was drawn for (`v1:<short>:<rev>:un`), so one that arrives late never takes back a later answer. An Undo button drawn before the update, alive for a minute, says it is out of date.
- A correction of a draft stays a correction when its job could be stored only on the second delivery; it used to run as an ordinary reply, without the instruction to rewrite.
- `recentTaps` marks an answer whose card was reopened with another question as `superseded: 1` and returns it with an empty title and no payload: both were the new question's, so the old answer read as an answer to it. `id`, `at` and `note` stay.
- Jobs that `onAction` queues with one press are told apart by their action and text, not by their order, so a handler that skips the job it has already done no longer loses the next one. The `enqueue` it is given takes an optional second argument, a name for the job that is the same on every delivery; give one when the text changes between deliveries or two jobs are identical.
- «Cancel» no longer says «cancelled» when the same draft was already confirmed on another card: it says that the mail is being sent or was sent.
- A draft whose text goes on in messages after the card (`more` above 0) has no Send button: nobody knows that those messages arrived, so the owner may not have seen what he would send. It goes out from the mail app, like any draft that does not fit.
- A send with two jobs (the hourly tick gave up on one that was still queued, and the owner pressed Send again) is run by one of them at a time: `POST /owner/draft-send/<id>/claim` answers `ok: false, state: 'sending'` while the other one holds its lease.
- When the first mail of a closed card is reported as sent, another draft attached in the same moment is no longer marked as sent, and a draft is attached to an open card only.
- Deploying this over any earlier version, or rolling it back: an update the other version took but did not answer has no key this one knows, and would run once more. Telegram keeps an unanswered update for up to 24 hours. Deploy when `getWebhookInfo` says `pending_update_count: 0` and nothing has been sent to the bot for a minute: then every update was answered and none can come again.

## 0.8.0 (2026-12-24)

- An answer that quotes a limit («you've hit your CI spending limit» in a mail) is an answer. `session-run` looked for the usage-limit sentence in every result, so such a turn was thrown away, the queue was paused and the turn was requeued with its try refunded, over and over. Only a run that failed, or left no result, can now be the usage limit, and the wording is `usage_limit.is_limit` for every caller.
- Plugin hook `owner_text(ev, ctx, text)`: the owner's own typed message before Claude runs. A plugin can deliver it elsewhere (a chat that is open on the Mac) or choose which Claude session continues. Card jobs and buttons never reach it. `chat_answer(ctx, text)`: the last look at what a chat turn says (answer and live line), for a plugin's own wall.
- An answer no longer waits for background work. `claude -p` prints its result and stays alive while a background task runs; `session-run` waited for the process, so at the workflow's `timeout_s` it threw a finished answer away and reported a timeout. Now a result goes to the chat 3 s after it appears if the process is still running, later results follow as their own messages, and a timeout after an answer is `done` plus one line saying the background work was stopped (`run.background_stopped`). A turn with no answer still fails as before.

## 0.7.0 (2026-11-19)

- A rejected-ack incident (`incident:ack:<event id>`) expires itself on the hourly tick once that event is `done`: the card has no cause left. `lib.ts` exports `applyExpire` so an extension can settle its own notices the same way.
- `make release` refuses to tag a commit that is not on `origin/main` (`scripts/release-guard.sh`, tested): v0.6.3 was once tagged on a commit no branch held.
- `docs/migration.md` removed: it was one private bot's plan for moving onto the core, of no use to someone starting fresh. The submodule workflow it held (core changes made in `core/`, the scrub hook there) is in `docs/extending.md`.

## 0.6.3 (2026-11-19)

- `bot-item reopen` says what it does (clears the working mark after a failed run) and exits 1 on a closed card with the way that works (put it again with changed content), instead of printing "(no change)".

## 0.6.2 (2026-11-19)

- Test isolation is structural: `pult.paths.url()` refuses any non-loopback worker URL while `PYTEST_CURRENT_TEST` is set, so a test that forgot to point at its own worker cannot post into a live chat. A test that really talks to a live worker sets `PULT_ALLOW_LIVE_IN_TESTS=1`.

## 0.6.1 (2026-11-19)

- `check-public` refuses a commit whose author or committer address is not a noreply one (`git var GIT_AUTHOR_IDENT`), in every checkout including a submodule one; two earlier public commits carry such an address and are listed by hash instead of rewriting public history.

## 0.6.0 (2026-11-19)


- Runner: `Registry.register(..., session=False)` for a job queued without a chat session (the handler gets `sess == {"id": ""}` and nothing is looked up), `ActionResult.exit_code` for the runner's process exit code.
- Plugin hook `placeholders() -> dict`: extra `{NAME}` placeholders in workflows and rules (`{PULT}` and `{WORK}` stay built in). `PULT_AGENT_RULES`: a file that replaces the packaged agent rules.
- The rejected-ack incident card is worded through `strings()` (`run.ack_title`, `run.ack_body`).
- Draft progress: an unchanged draft text is sent again every `PULT_KEEPALIVE_S` (15 s) because a Telegram draft is a 30 s preview.

## 0.5.1 (2026-11-19)


- `lib.ts` exports grammY's `InputFile`: a private layer that sends files through `ctx.api` must use the core's copy (a second grammY install makes `InputFile instances must be sent via grammY`).

## 0.5.0 (2026-11-19)

Extension seams used by a complete private layer (shell options, keyed credentials, command override, queue hooks).


- `tg-channel`: the one-line file notes go through the string table (`channel.file_note`), so a translation covers them.

- `lib.ts` also exports `grammyTg` and `itemsRoute` (a private layer builds a Tg for its own sends; tests drive the items route directly).

- Session ages (`5 min`, `2 h`, `1 d`) go through the string table (`agoMin`, `agoHour`, `agoDay`); `locales/ru.ts` now covers every key of the table, queue, sessions and chat included.
- Plugin hook `tz_label(tz)`: a short zone name in `bot-item now` and note headers.

- `Extension.keyed(req, ctx)`: a second credential for part of the API (a device that may lease only its own events). `QueueHooks.seen(db, slot, now)` runs on each interactive/background pull before the pause check; `PullArgs.db` lets a filter or slot query D1. `upsertItem` and `Incoming` are exported from `lib.ts`.
- `lib.ts` exports what private extensions import from the card layer: `ACTIONS`/`addActions`, `upsertItem`, `applyWork`/`applyUnwork`, `metaOf`, `groupOf`, `streamOf`, `configureCards`, the draft helpers, `withSettings`/`setFlag`/`flagOn`, `authenticate`/`authenticateUser`.
- `createApp` shell options: `ownerTz(env)` (async, the owner's zone from a row or a heartbeat), `withEnv(env)` (stored switches over deploy variables, once per request or tick), `botInfo` (no getMe on a cold start), `cards` (the deployment's card configuration).
- `Command.override`: an extension's command replaces the core command of the same name (/status, /help, /start...); the menu lists it once.
- Group of a card id: the leading alphanumeric run (`gmail-abc-def` is `gmail`), as the private bot always read it.
- `lib.ts` exports `RU`, `configureCards`, `statusLine`, `localDate`, `sweepStreams`, the protected-day helpers, `recentTaps`, `withSettings`, `setFlag`, `flagOn`, `pausedUntil`, and the `Item`, `Op`, `CardConfig` types.

## 0.4.1 (2026-11-19)

- `createApp({ pathAliases })`: a private bot's old URLs (`/owner/...`, `/readmodel`) keep working after their handlers moved under `/x/<name>/`; the longest alias wins. Scripts and devices that call the old paths change nothing.

## 0.4.0 (2026-11-19)

The core grows to a superset of the private bot's card, queue and front layers, so a private layer is extensions only.

- Mac side, from the private bot's scripts: `bot-say` gains `--roll --photo --doc --issue --keyboard --replace --topic/--thread` (ignored) and `BOT_SAY_LEGACY`/`PULT_SAY_LEGACY`; the wall is `PULT_DENY_FILE` plus plugin `wall()`; new hooks module (`pult.hooks`) and user-text overrides (`pult.i18n`, plugin `strings()`).
- `/say` is its own module: `key` with `replace`, `photo_b64`, `doc_b64`/`doc_name`, `keyboard`, `issue`/`thread`/`topic` ignored, and an `Extension.say.before` hook. The stop button's tap is answered with a silent line (`stoppingDraft`). Queue-layer texts are in the strings table. Settings: `withSettings`, `setFlag`, `flagOn`; a `PROGRESS_DRAFT=0` row turns drafts off.
- Queue hooks (`Extension.queue`): slots of an extension's own (`pull(db, '<name>')`, with a `gate`), filters on the core slots, lease length and a heartbeat ceiling per row, a recovery step that runs before dead leases are requeued, longer expiry for chosen events. Priority 3 (other people's events) belongs to the interactive slot after 0 and 1. `enqueue` takes per-call `extra` columns. Migration `core:0003_lease_columns` (`events.lease_started`, `events.leased_by`); migrations may carry `addColumns`, which skips a column the table already has.
- Front hooks: `Extension.fence`, `Extension.ownerMessage` (with `MessageCtx`), route auth `tma_user`, `ctx.user` on `tma` routes; `createApp` options `strings`, `menu`, `replyKeyboard`, `hourlyCron`, `appAssets`; `RICH=0` plain-text switch in `grammyTg(api, rich)`. `docs/extending.md` lists them.
- `bot-item`: `--answers --money --hard-due --hold --direct`, `reply-draft`, `flag`, `seen`, `now`, `tg://user?id=` card links; plugin hooks `item_args`, `item_gate`, `item_payload`, `item_after` and `item_commands` carry a private feed's rules (contract, mutes, reap) without a fork.
- `session-run` and `tg-channel`: every sentence the owner reads goes through `pult.i18n` (plugin `strings()`); plugin `draft_rules()` and `agent_rules()` extend the fixed rules.
The card layer of the private bot, generic and neutral.

- Cards: held and folded cards (one note behind the cap, `hold: true` on POST), the sweep with a daily cap of today-cards, ring and bump, `origin_user`, the roll and digest views, the button grammar and its taps (done with a one-minute undo, "not needed" with a reason menu, later with a day picker), protected days, the standup's "hanging" line.
- Replies and drafts: the reply button (`rp`), a mail draft on the card with send on confirm (`send_draft`, `sy_`, `sn`, `fix_draft`; the send itself is a queue event, the core never talks to Gmail), a chat reply to copy, `POST /items/:id/draft` and `/reply-draft`, `/owner/draft-send*`, `DRAFT_SENDS_PER_DAY`.
- One string table (`strings.ts`) holds every user-facing word, English by default; `locales/ru.ts` is a complete Russian map. `cardconfig.ts` carries what a deployment decides: groups, glyphs, reply groups, the card's own verbs, unmutable ids, account labels, `onAction`, `filterOps`, `todayCap`.
- Migration `core:0002_cards` is additive and idempotent: it adds `origin_user`, `bumped_at`, `held`, `folded_at` only where missing (pragma check) and creates `draft_sends`, so it is a no-op on a database that already has them.
- `handleCallback` now takes the owner id as its third argument and an `opts` object (`sessions`, `sendCap`).

## 0.3.1 (2026-11-19)

- `make hooks` works inside a submodule checkout (`.git` is a file there; the hook goes where `git rev-parse --git-path hooks` says).

## 0.3.0 (2026-11-19)

Alignment with the private bot that has run these paths against real Telegram.

- `sendMessageDraft` text is cut at 4000 characters, the limit the live bot ships with (was 4096).
- Done carries the card's urgency colour: now red, today blue, later green (was always green). Not needed stays red.
- `bot-say`: a test pins that an oversize single paragraph loses no word and splits none (the cut itself was already in 0.2.0).
- The rest of the stream path (stop button, fallback to the edit path on any refusal) was compared line by line with the live bot's and needed no change.

## 0.2.0 (2026-11-19)

The core becomes a library.

- Worker: `createApp({ extensions })` and the `Extension` contract (routes under `/x/<name>/`, slash commands, callback prefixes, queue-action `onAck`, scheduled handlers, Mini App panels, migrations applied after the core's, a typed Env). `src/index.ts` is `createApp()` with none. `docs/extending.md`, a tested toy extension in `worker/examples/`.
- Migrations: lazy, once per isolate, recorded in `_migrations`; the core schema is `core:0001_init` (generated from `schema.sql`). No manual `d1 execute` step any more.
- Mini App, served by the worker at `/app/`: initData checked by HMAC or by Ed25519 signature (no token needed, `bot_id` plus Telegram's key), one-hour window, owner only. A generic read-only view (open cards, sessions, queue depth and the usage-limit pause, recent runs), declarative panels from extensions, `startapp` deep links (`card_<short>`, `session_<id>`, `panel_<id>`), fullscreen and add-to-home-screen buttons. Write-back is a D1 switch, off by default (`/appwrite on|off`). `/app` command and the chat menu button.
- Telegram: streamed progress through `sendMessageDraft` with the stop button, `stopped_message_generation` handled like `/stop`, coloured and greyed-out buttons. All three fall back or switch off by flag. **Untested against a real client.**
- Python: the Mac side is the `pult` package with console scripts (`pult-run`, `session-run`, `bot-item`, `bot-say`, `tg-channel`, `live-session`), an action registry, `PULT_PLUGINS` plugin loading, every path from the environment, packaged default workflows with an override.
- `Extension.outsiders` (a private layer claims non-owner updates, the family seam) and `Extension.eventColumns` (extra NOT NULL columns on `events`, the live-database seam). `docs/migration.md`: moving a private bot onto the core as a submodule.
- `make check-public` and a pre-commit hook: generic id, host and key patterns plus your own list from a file outside the repo.

## 0.1.0

First public cut: owner-only webhook, cards with Done, Later, Not needed and More buttons, a priority queue with lease, heartbeat and ack, sessions addressed by reply, `/new`, `/sessions`, `/stop`, `/status`, a files proxy, the live slot, Markdown to Telegram HTML, the Mac scripts and tests.
