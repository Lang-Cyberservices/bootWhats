# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

BootWhats is a WhatsApp group moderation bot built on `whatsapp-web.js` (Puppeteer/Chromium). It listens to group messages, moderates NSFW images via a local TensorFlow/NSFWJS model, handles slash commands, and optionally connects to a local LLM (Ollama) to respond when mentioned.

## Commands

```bash
# Start the bot (scans QR on first run)
node index.js

# Start the image-analysis worker (separate process; required for moderation)
node services/analyzer/worker.js

# Both at once, the way production runs them
pm2 start ecosystem.config.js

# Database (MariaDB via Docker)
docker compose up -d
npx prisma migrate deploy      # apply migrations
npx prisma generate            # regenerate client after schema changes

# Management panel (PHP built-in server; router.php enables the /admin path)
php -S localhost:8080 -t tools/gestao/public tools/gestao/public/router.php

# Validate a local image against NSFW logic (returns JSON)
node tools/validate_evidence_md5.js /path/to/image.webp

# Calibrate moderation: score a folder with every NSFWJS model, write labels.csv,
# print confusion matrix and threshold sweep. NSFWJS only — no LAION. Read-only.
node tools/nsfw_eval.js storage/eval --models=inception_v3,mobilenet_v2_mid --limiar=0,95

# Populate `animals` from the Wikipedia lists of Brazilian fauna (idempotent; re-running only
# fills in descriptions/images that failed). --dry-run parses the lists and touches nothing.
node tools/import_animals.js --dry-run
node tools/import_animals.js --log=/tmp/animals.log

# Chess board renderer + rules check (no WhatsApp, no DB)
node tools/xadrez_preview.js "e4 e5 Nf3 Nc6 Bb5" /tmp/board.png
node tools/xadrez_preview.js --rules

# Letreco board renderer + scorer/normalizer check (no WhatsApp, no DB)
node tools/letreco_preview.js "CASA" "CAMA,SACO,AAAA" /tmp/letreco.png
node tools/letreco_preview.js --rules

# /pokemon silhouette + reveal + hint captions (fills the `pokemons` mirror unless --no-db)
node tools/pokemon_preview.js 132 /tmp/poke.png
node tools/pokemon_preview.js --rules
```

There are no automated tests (`npm test` exits with an error by design).

## Architecture

**Two processes**
Image analysis runs in its own process (`bootwhats-analyzer`), separate from the bot
(`bootwhats`). This is not optional plumbing: `model.classify` from `tfjs-node` blocks the event
loop of whichever process runs it, and when that was the bot's loop, the Puppeteer CDP responses
stalled and replies took minutes. The two processes share MariaDB and a spool directory; nothing
else. See `ecosystem.config.js`.

**Entry point — `index.js`**
Initializes in sequence: database → media ingest/dispatcher → WhatsApp client. The bot only starts
if the DB connection succeeds. In the default `queue` mode it never loads `tfjs-node` or `sharp`.
The WhatsApp session persists in `.wwebjs_auth/`.

**Message pipeline (every group message)**
1. `MediaIngest` — tries to avoid the download entirely first: WhatsApp ships a `filehash` (SHA256
   of the original file, stable across senders) in `msg.rawData`, so an image already judged is
   resolved straight from `media_hashes`, and one already queued reuses the spooled file. Only on a
   miss does it call `downloadMedia()`, compute the MD5, check `media_hashes` again, write to
   `MEDIA_SPOOL_DIR` and enqueue in `media_analysis_jobs`. Not every WhatsApp Web build exposes
   `filehash`, so every shortcut is guarded and falls back to the download path. No inference
   happens in the bot process.
2. `CommandHandler` — handles `/`-prefixed commands. Rate-limited in memory (`commandHistoryByUser` map). All commands are in this single large class (`services/CommandHandler.js`).
3. `LlamaResponder` — calls a local Ollama-compatible endpoint when the bot is @mentioned or someone replies to its message.

`VerdictDispatcher` polls `media_analysis_jobs` every `VERDICT_POLL_MS` for finished NSFW verdicts,
rehydrates the message with `client.getMessageById` and deletes it. Failures to delete (message gone,
outside WhatsApp's deletion window) are logged as `IMAGE_DELETE_FAILED` rather than swallowed.

**Analysis worker — `services/analyzer/worker.js`**
Claims one job at a time from `media_analysis_jobs`, so concurrency is 1 by construction. Consults
`media_hashes` *before* reading the spool file — several messages carrying the same image share one
file and one inference. Jobs stuck in `processing` past `JOB_LOCK_TIMEOUT_MS` return to the queue;
after `JOB_MAX_ATTEMPTS` they become `failed`. The worker exits every
`ANALYZER_MAX_JOBS_BEFORE_EXIT` jobs so PM2 recycles it and native TF memory is reclaimed.

`ImageAnalyzer` is now a pure engine: `analyze(buffer, { mimetype, isSticker, filePath })` with no
WhatsApp or DB coupling. `nsfwScore` is `max(Porn, Sexy, Hentai)` (log/reporting only). The rules
live in `analyzer/moderationPolicy.js` — numbers and AND/OR structure in code, deliberately not in
`.env`, so a policy change goes through git: Vision is consulted when `Porn >= 0.3`, `Sexy >= 0.3` or
`Hentai >= 0.4`, otherwise the image passes. NSFWJS never blocks on its own. `isNsfw: null` means
undecidable (Vision down) — the job retries and nothing is cached or deleted. Note what that costs:
with no local hard block, a missing API key means everything past the gate is retried
`JOB_MAX_ATTEMPTS` times and then passes, so the worker warns loudly at boot.

**NSFWJS models.** Production loads `models/inception_v3`, which is the v1.0 artifact from
`GantMan/nsfw_model` — the only Inception v3 ever published, so there is no newer version of it.
There *is* a newer weights release, v1.1.0 (2020), but it ships a different architecture:
`nsfw_mobilenet_v2_140_224`, which nsfwjs exposes as `MobileNetV2Mid` and bundles inside the npm
package (no download). `tools/nsfw_eval.js` scores both so the choice can be made on data. Upgrading
the nsfwjs *library* (4.2.1 → 4.4.0) changes no weights and buys no accuracy.

**Google Vision SafeSearch** (`analyzer/VisionClient.js`) replaced the LAION sidecar — a Python
process holding ~1.5 GB of CLIP resident, paid for by every restart. It is a plain REST call with
`fetch`, authenticated by `GOOGLE_VISION_API_KEY` in the query string; the official SDK only accepts
service accounts and would drag in gRPC/protobuf for one endpoint. Vision levels are compared as
numbers on a 0..1 scale (`likelihoodValue`: level/5, so `UNKNOWN` = 0 never blocks alone, `LIKELY` = 0.8,
`VERY_LIKELY` = 1). Blocking: `adult > 0.6`, or `racy = 1` **and** NSFWJS agreeing (`Porn >= 0.8` or
`Sexy >= 0.8` or `Hentai > 0.9`) — `racy` (beach, gym, cleavage) alone no longer blocks. NSFWJS classes
are a softmax summing to 1, so "Porn and Sexy both > 0.8" can never hold; the confirmation is an OR.
The verdict's `reason` says which rule fired: `VISION_ADULT`, `VISION_RACY_CONFIRMED`, `VISION_PASS`.
`media_hashes` caches `isNsfw = true` forever, so an image wrongly removed under an older policy is
still removed if resent — the policy change does not re-judge the cache.

Every failure path in `VisionClient` throws, deliberately: that is what `ImageAnalyzer` turns into
`isNsfw: null`. Returning an optimistic verdict there would silently release content whenever the
API was down. The image sent to Vision is **not** the 299×299 tensor frame — that one is distorted by
`fit: 'fill'`. `getSafeSearch` re-renders from the original buffer at ≤1024px JPEG, always a single
frame (`page: 0`), because Vision handles animated webp/gif poorly.

`tools/nsfw_eval.js` measures NSFWJS alone against a single threshold and writes a pt-BR CSV
(`;` separator, comma decimals). It does not call Vision — labelling a corpus should not cost API
requests.

Set `IMAGE_ANALYSIS_MODE=inline` to fall back to analyzing inside the bot process (the pre-queue
behavior) without a redeploy.

**Services**
| File | Role |
|------|------|
| `database.js` | Prisma + MariaDB driver adapter; exports `prisma` singleton |
| `MediaIngest.js` | Bot side of image moderation: download, MD5, cache check, enqueue |
| `MediaQueue.js` | All access to `media_analysis_jobs`; shared by bot and worker |
| `VerdictDispatcher.js` | Applies finished verdicts (delete + warn) in the bot process |
| `ImageAnalyzer.js` | Pure NSFW scoring engine (sharp + NSFWJS + Vision), no side effects |
| `analyzer/worker.js` | Entry point of the `bootwhats-analyzer` process |
| `analyzer/VisionClient.js` | Google Vision SafeSearch over REST; throws on every failure |
| `AuditLogger.js` | Writes structured events to the `logs` table via Prisma |
| `ErrorLogger.js` | Persists fatal/unexpected errors to `error_logs`; never throws itself |
| `BotStatus.js` | Connection state + heartbeat in `bot_status`, history in `bot_connection_events`, polls `bot_commands`; never throws |
| `OracleService.js` | Weekly horoscope-like predictions via Gemini API; cached per phone+week in `oracle_predictions` |
| `StatsCounter.js` | Buffers message/command counts in memory, flushes to `message_stats` and `message_stats_buckets` periodically |
| `DiceRoller.js` | Parses dice notation (e.g. `2d6+3`) from messages |
| `WelcomeService.js` | Sends welcome messages on `group_join` events using config from `welcome_configs` table |
| `AgeService.js` | `/minhaidade` — personal link by DM, registered age, and the group announcement of `user_ages` rows |
| `VersionAnnouncer.js` | Broadcasts pending rows from `version_announcements` on the `ready` event, then marks them sent |
| `FolhasSync.js` | `/folhas` — syncs the book-club group with the `folhas` system's `users` table and reports the active vote (see below) |
| `MessageFilter.js` | Keyword-based message filter (currently commented out in `index.js`) |
| `ProxyPool.js` | Only access to the `proxies` table: picks 10 candidates, records success/fail, auto-deactivates |
| `MediaDownloader.js` | `/video` and `/musica` — runs `yt-dlp` through the proxy pool (parallel probe, then download) |
| `mediaUtils.js` | Saves deleted media as evidence files |
| `soundSticker.js` | `/sticker` on a video with sound — ffmpeg renders the WebP + AAC audio, uploads the audio through WA Web, sends `stickerAudio` (see below) |
| `mediaHealth.js` | Timeout for media download/send; counts consecutive timeouts and fires the reconnect |
| `messageUtils.js` | Extracts consistent sender IDs from messages |
| `games/forca.js` | `/forca` — hangman, free-for-all, static images from `storage/forca/` |
| `games/xadrez.js` | `/xadrez` — 1v1 chess, rules via `chess.js`, strict turns, expiry sweeper |
| ↳ `/xadrez solo` | Hidden mode, `DEV_GROUP_ID` only: plays against "Diogenes", who picks a random legal move from `chess.moves()`. Everything else (scoring, 10-move minimum, persistence) runs through the normal code path, so a solo game exercises the whole feature — including a `diogenes@bot` row in `game_scores`. Outside the dev group the argument is refused with a canned line. |
| `games/chessBoard.js` | Renders the chess board PNG with `canvas` (sprites in `storage/xadrez/pieces/`) |
| `games/letreco.js` | `/letreco` — Wordle in the group: one shared board, 10 attempts, guesses arrive as replies |
| `games/letrecoWords.js` | Pure normalizer + two-pass green/yellow/red scorer; no Prisma, no WhatsApp |
| `games/letrecoBoard.js` | Renders the letreco board PNG with `canvas` (letters drawn, no sprites) |
| `games/pokemon.js` | `/pokemon` ("Quem é esse Pokémon?") — silhouette, free-for-all, a hint every 3 wrong guesses, 10-min expiry |
| `games/pokemonData.js` | Lazy `pokemons` mirror of PokeAPI, pt-BR translation, name normalizer and `maskName` |
| `games/pokemonImage.js` | Renders the silhouette and the reveal PNG with `canvas`; crops the sprite to its visible pixels |

Games follow a shared pattern: in-memory `Map` keyed by `chatId`, write-through to Prisma so a
restart rehydrates via `loadActiveGames()`, and player input arrives as a **reply to the bot's last
round message** (matched against `roundMessageIds`) rather than as a command. Non-command messages
reach them from the `if (!isCommand)` block in `index.js`. Aggregate points for every game live in
`game_scores`, keyed by `gameType` (`forca`, `xadrez`, `letreco`, `pokemon`) and `year` — the 🎮 section of `/rank` groups
by `authorId` without filtering `gameType`, so a new game shows up there for free.

`/rank` only ever shows the current year, so everyone restarts from zero on January 1st and past years
stay in the database. Games filter `game_scores.year`; messages/commands sum the `month` rows of
`message_stats_buckets` since January 1st (`message_stats` is the all-time counter, not used by `/rank`),
and `/rank semanal` sums `day` rows because the week bucket straddles the turn of the year.

`/forca` and `/letreco` share their answer banks (`dictionary`, `movies`, `countries`, `animals`) and
the end-of-game reveal in `games/answerInfo.js`. `/forca` also has a `pokemon` mode (`/forca pokemon [1-9]`,
part of the random draw) that picks through the same `getPokemon` as `/pokemon`, stores the dex number
in `answerRef`, compares whole-name guesses with `normalizeName` (punctuation-insensitive, unlike the
other modes) and reveals with `buildPokemonMessage` — the coloured render plus the same facts line. The `fauna` category draws from `animals`, which is
filled by `tools/import_animals.js` and nothing else — an empty table just means the category
answers "não encontrei". `animals.img_url` is the Commons *original* (can be tens of MB, or SVG), so
`buildAnimalMessage` never sends it as is: it asks `Special:FilePath/<file>?width=800` for a
thumbnail, with its own `User-Agent` because Wikimedia rejects requests without one (which rules out
`MessageMedia.fromUrl`). A whole-answer guess in `/forca` treats hyphens as spaces, so "tatu bola"
matches `tatu-bola`.

`/letreco` is the strictest use of that pattern: a guess only counts as a reply to
`currentRoundMessageId`, and a reply to an older board is answered with "tabuleiro desatualizado"
instead of being applied — that plus the in-memory `processing` flag is what serializes two people
answering the same board at the same instant. Nothing but an accepted guess consumes an attempt or
changes whose turn it is; a wrong length, a stale board or the 60 s same-player cooldown all leave
the game untouched. Guesses are **not** checked against the category bank — the deliberate choice
was to let people probe letters with any word of the right length; `isGuessAcceptable()` is the one
place to change if that ever flips.

`/pokemon` relaxes that pattern on purpose: a guess counts as a reply to *any* round message of the
active game, because a name guess doesn't depend on board state. Every third wrong guess raises
`hintLevel` (generation + types → letter count with first/last letter → flavor text with the name
masked) and re-sends the silhouette; the winner gets `10 − 2×hintLevel`. A per-player cooldown
(`POKEMON_COOLDOWN_MS`) keeps one person from spamming through the hints. Pokémon data lives in
`pokemons`, a mirror of PokeAPI filled **on demand** by `getPokemon(id)`: the first draw of an id
calls `pokemon-species` + `pokemon` and stores the row, later draws read only the DB. The sprite is
not stored, only `image_url` (HOME render, falling back to official artwork). The description is
stored in pt-BR: PokeAPI's own `pt-br` flavor text if it exists (practically never), otherwise
Google Cloud Translation v2 with `model: 'nmt'`, authenticated with `TRANSLATE_API_KEY` in the query
string. It is a separate key on purpose: the Gemini key is restricted to the Generative Language API
and Google won't let it call Translation (`API_KEY_SERVICE_BLOCKED`), so there is no fallback to
`GEMINI_API_KEY`. On a failed translation the row is saved with `description = null`
and `description_en` filled, the game shows the English text, and only the translation is retried
the next time that id is drawn.

**Database (Prisma + MariaDB)**
Schema lives in `prisma/schema.prisma`. Key models: `Log`, `MediaHash`, `MediaAnalysisJob`, `OraclePrediction`, `MessageStats`, `MessageStatsBucket`, `Admin`, `WelcomeConfig`, `Joke`, `PowerAnimal`, `PhilosopherProtector`, `UserHoroscope`, `DailyHoroscope`.

`media_analysis_jobs` is the analysis queue. It is keyed by `messageId`, not by `md5`: five people
posting the same sticker produce five messages that each need deleting. Deduplication of the
*inference* happens against `media_hashes`.

**WhatsApp client lifecycle**
`client.destroy()` calls `browser.close()`, which hangs forever when Chromium stops responding —
exactly the state that triggers a reconnect. So `destroyClient()` races it against
`CLIENT_DESTROY_TIMEOUT_MS` and then SIGKILLs `client.pupBrowser.process()`. Reconnects are
serialized through a single `reconnectPromise`, because the watchdog and the `disconnected` event
can fire together and used to open a second Chromium. `SIGINT`/`SIGTERM`/`exit` handlers tear the
browser down so `pm2 restart` doesn't leave one orphaned.

The watchdog (every `WATCHDOG_INTERVAL_MS`, default 3 min) only checks `getState()`, which misses one failure mode: WhatsApp Web's media pipeline
stalls inside the page (downloads and uploads never resolve) while text keeps working and the
socket stays `CONNECTED`. `services/mediaHealth.js` covers it — `withMediaTimeout` caps every
`downloadMedia()` and every media `client.sendMessage` at `MEDIA_OP_TIMEOUT_MS` (instead of the
5-minute Puppeteer `protocolTimeout`), and `MEDIA_STALL_THRESHOLD` consecutive timeouts trigger
`triggerClientReconnect()` plus a `media.stalled` row in `error_logs` carrying a snapshot of the
page (uptime, socket state, heap). The root cause is still unknown; those rows are the evidence.
The wrapper swallows the late rejection of the original promise on purpose — otherwise it would hit
the global `unhandledRejection` handler and kill the process.

`client.initialize()` resolving does **not** mean the bot is live. `ready` is emitted from
`onAppStateHasSyncedEvent`, a callback the *page* invokes once `Socket.hasSynced` flips; that
callback builds `client.info`, wires the message listeners (`attachEventListeners`) and only then
emits `ready`. If it throws, puppeteer hands the rejection back to the page, WA Web swallows it, and
since `hasSynced` never flips again nothing retries: a healthy, synced Chromium with no listeners and
not a single log line (it happened on 2026-12-04 after a media-stall reconnect, for hours). Two
pieces cover it. `startClientWithRetry` arms a `CLIENT_READY_TIMEOUT_MS` timer (default 10 min) once
it returns — even when the attempts ran out — and the watchdog (now started before the first
`ready`) checks the same condition; either one writes `client.ready_timeout` to `error_logs` and
reconnects, except while a QR/logout is waiting for a human (`awaitingAuth`).
`services/wwebjsCallbackGuard.js` wraps the lifecycle callbacks (`onAppStateHasSyncedEvent`,
`onAuthAppStateChangedEvent`, `onQRChangedEvent`, `onLogoutEvent`) by replacing
`exposeFunctionIfAbsent` in `whatsapp-web.js/src/util/Puppeteer` so their exceptions land in
`error_logs` as `wwebjs.<callback>` before reaching the page. It must be required **before**
`whatsapp-web.js`, because `Client.js` destructures that export at load time.

To inspect a live bot without restarting it: Chromium listens on a random local debugging port
(`sudo ss -ltnp | grep chrom`); `puppeteer.connect({ browserURL, defaultViewport: null })` plus
`browser.disconnect()` reads the page without touching it. Each exposed function carries
`lastSeq` (calls) and `callbacks` (pending in node) on the page side, which is how the incident
above was told apart from a hang.

**Connection status and pairing from the panel**
The bot and the `tools/gestao` panel talk only through MariaDB here too. `services/BotStatus.js`
keeps one row per process in `bot_status` (`process` = `bot` | `analyzer`): `state`
(`starting|qr|authenticated|ready|reconnecting|disconnected|logout|stopped`), `waState`, the
current `qr` string, timestamps and `reconnects` since boot. It is upserted on every state change
and every `BOT_STATUS_HEARTBEAT_MS` (15 s); `lastMessageAt` is kept in memory and only goes out with
the heartbeat. The panel treats a heartbeat older than 60 s as `offline` (`Gestao\BotHealth`) — the
stored state is stale then, so a dead process is told apart from a disconnected one. Every
lifecycle hook in `index.js` (`qr`, `authenticated`, `ready`, `disconnected`, `auth_failure`,
`change_state`, ready timeout, media stall, exhausted retries) also writes a row to
`bot_connection_events`, and `triggerClientReconnect(source)` records *why* it reconnected. Events
older than 30 days are pruned at boot. The analyzer writes only a heartbeat row.

`GET /status` (public route of the panel, `StatusController`) is the JSON for other systems:
HTTP 200 when the bot is `ready` and alive, 503 otherwise, so uptime monitors need no parsing.
Without a token it returns only `ok`/`state`/`heartbeatAgeSec`; with `STATUS_API_KEY`
(`Authorization: Bearer`, `X-Api-Key` or `?key=`) it adds bot details, the analyzer, queue stats,
unresolved errors, version and the last 10 events. A wrong token is 401. The QR never leaves
through `/status`. `?route=connection` (admin) draws the QR in the browser
(`qrcode-generator` from cdnjs) and polls `?route=connection&format=json` every 3 s; it also lists
the last 50 events and has a "Reconectar" button. That button inserts a `reconnect` row into
`bot_commands`; the bot polls every 5 s, claims it with a conditional update and runs
`triggerClientReconnect('painel')`. A request older than 5 min when picked up (bot was down) is
marked `failed` instead of run, and `running` rows left by a crash are failed at boot.

**System page of the panel (`?route=system`)**
Start/stop/restart/reset-counter and log tail for `bootwhats` and `bootwhats-analyzer`. `Gestao\Pm2` is
the only code that runs the PM2 CLI. It names both processes explicitly and never uses `all`, since the
server may run other apps under the same PM2. Status comes from `pm2 jlist`, whose `pm2_env` carries
every env var of the process, so `list()` returns hand-picked fields only. Commands run through
`proc_open` with a minimal environment on purpose: `Config::env()` does `putenv` of the whole `.env`,
and PM2 would freeze those values into an app registered from the panel. `start` skips processes
already running (`pm2 start <name>` would restart them) and registers a missing one with
`ecosystem.config.js --only`. The binary is `PM2_BIN`, or the newest PM2 across the nvm Node versions.
`pm2 update` and `delete` are deliberately not offered.

**Sound stickers (`/sticker` on a video)**
A sound sticker is an ordinary animated WebP sticker plus a *separate* encrypted audio attachment:
the message carries `stickerAudio` (`directPath`, `mediaKey`, `filehash`, `encFilehash`, `size`,
`mimetype`, `duration`), which WA Web turns into the `audioMessage` of the `StickerMessage`
(`WAWebStickersGenerateStickerMessageProto`). The WebP holds no audio; the phone only writes a
`sound-sha256` into its EXIF. whatsapp-web.js knows none of this, but it spreads `options.extra` into
the outgoing message, so `soundSticker.js` uploads the audio itself (`encryptAndUpload`, `type:
'audio'`, a 32-byte base64 `mediaKey`) and sends `{ sendMediaAsSticker: true, extra: { stickerAudio } }`
— no patch to the lib. The audio must be Opus in OGG (`audio/ogg; codecs=opus`, 48 kHz mono, ~32 kbps,
what the phone produces): AAC in `audio/mp4` passes WA's validator but the phone shows the sound icon
and then "não foi possível reproduzir". It renders the WebP and the EXIF itself too, so it passes no
`stickerName`/`stickerAuthor` (the lib would overwrite that EXIF); the EXIF chunk is appended to the
RIFF by hand because `node-webpmux` clears the VP8X alpha flag when re-saving an animated WebP (the
transparent padding turned black). Before sending it asks WA's own
validator (`WAWebSoundStickerUtils.isCompleteStickerAudio`) and checks the
`sound_stickers_consumption_enabled` AB prop; any failure, a missing `ffmpeg`/`ffprobe`, or an audio
track that is silence (`volumedetect` max below −50 dB) falls back to the plain silent sticker. The
hidden `/stickerinfo` (only `DEV_GROUP_ID`) dumps a quoted sticker's `rawData` — including the full
`stickerAudio` — saves the file to `storage/sticker-probe/`, runs `ffprobe` on non-WebP media, and
downloads + decrypts the `stickerAudio` attachment (HKDF "WhatsApp Audio Keys", AES-256-CBC, 10-byte
HMAC) checking both hashes, so a broken upload is told apart from a playback problem.

**Media sending compatibility**
Sending images broke when WhatsApp Web changed its internal media format: `MediaData` carries a
private `__x_id` that overwrote the outgoing `MsgKey`. Two fixes, both required:
`scripts/patch-whatsapp-media.js` (run by `postinstall`, idempotent) injects `delete message.__x_id;`
into the installed `whatsapp-web.js/src/util/Injected/Utils.js`, and `index.js` wraps
`client.sendMessage` to force `sendSeen: false` (the current WA Web's `sendSeen` hangs sends). The
deploy runs `npm run verify:media-patch` and fails if the patch is missing, so don't drop either
piece as dead weight; remove them only once the upstream lib ships the fix. Ported from `zapbot`.

**Dev/prod separation**
`APP_ENV=development` enables verbose logging. `DEV_GROUP_ID` restricts the bot to a single WhatsApp group — in dev mode only that group is processed; in prod that group is excluded.

**Version announcements**
`version_announcements` holds rows with `version`, `notes` and a `sent` flag. On the `ready` event,
`VersionAnnouncer.announcePending()` picks up every row where `sent` is false, broadcasts `notes` to
every group the bot is in (`client.getChats()` filtered by `isGroup`, or just `DEV_GROUP_ID` in dev
mode), and marks the row sent — best-effort, so one failing group doesn't cause a resend to
everyone else on the next restart. There is no command or CLI to insert a row: announcing a version
means creating an otherwise-empty migration and hand-editing it to `INSERT` the row, so the
announcement ships in the same PR/deploy as the change it describes:
```bash
npx prisma migrate dev --create-only --name announce_v2_4
# then edit the generated migration.sql:
# INSERT INTO version_announcements (version, notes, createdAt) VALUES ('2.4', 'texto do aviso', NOW());
```
`prisma migrate deploy` in the existing CI pipeline applies it on the next deploy, and the next bot
restart sends it. `/sobre` reads the `version` of the most recent row (`orderBy: { id: 'desc' }`,
regardless of `sent`) to show the current version — so every new announcement migration also updates
what `/sobre` reports, with no separate place to bump.

**Error persistence**
`error_logs` holds fatal/unexpected errors from both processes (`process` is `bot` or `analyzer`; `gestao` for the panel, see below),
written through `ErrorLogger.logError(err, { process, context })` — never thrown from itself, only
`console.error`s if the insert fails. This is deliberately narrow, not a mirror of every
`console.error` in the codebase (most command/game failures stay console-only): it covers
process-level failures, a global `uncaughtException`/`unhandledRejection` safety net in both
`index.js` and `services/analyzer/worker.js` (neither existed before this — an error outside any
try/catch used to crash the process with nothing beyond raw pm2 stderr), and the external-API calls
behind `/oraculo`, `/filme`, `/news`, `/livros` (Gemini, TMDB, GNews, publishnews.com.br scrape) —
those are the commands most exposed to third-party outages, so their fetch/HTTP-status failures are
persisted with `context` values like `command./filme` in addition to their existing user-facing
"tente novamente" replies. `/livros` is the exception to the "tente novamente": a failed ranking
scrape (publishnews.com.br sits behind a Cloudflare challenge that answers 403 to non-browsers) only
replaces the ranking section with "Ranking indisponível" — the download links and the recommendation
come from the DB and are still sent. For now the scrape is switched off entirely
(`BOOKS_RANKING_ENABLED = false` in `CommandHandler.js`), so `/livros` always answers that way until
`fetchWeeklyBooksFromPublishNews` points at a source that allows it. Both global handlers persist then `process.exit(1)`; pm2's `autorestart`
brings the process back up. The `tools/gestao` admin panel reads this table as its post-login
landing page (`?route=errors`, see `AuthController::login()` and the `default:` case in
`public/index.php`) — rows can be marked `resolved` from there, and the screen shows only unresolved
rows by default (`?all=1` for history). The panel itself writes here too, with `process = 'gestao'`
(only the `/sua-idade` Gemini failures, context `page./sua-idade`).

**`/minhaidade` + `/sua-idade` (bot command + public page of `tools/gestao`)**
`/minhaidade` (aliases `/minha-idade`, `/idade`) replies with the registered age, or DMs a personal
link `SITE_URL/sua-idade?t=<token>` and says so in the group. Bot and page talk only through MariaDB.
`age_tokens` stores the sha256 of the token plus the person's identities and the group; it lasts 2 h,
a new request replaces the previous one, and the row is deleted in the same transaction that inserts
into `user_ages` (`UserAgeRepository::register`). Nothing else spends it: WhatsApp's link preview and
page reloads are GETs, and a Gemini failure keeps it valid for a retry. Without a valid token the page
only explains how to ask for one. `user_ages` is one row per person, global across groups, with `lid`
and `phone` unique separately because the same user may arrive with either identity. `age` is
Gemini's guess on `registeredAt`; `currentAge()` adds a year on each anniversary of the registration.
There is no redo: to let someone play again, delete their `user_ages` row. `AgeService` polls every
5 s for `announcedAt IS NULL` and announces in the group the command came from — age and Gemini's
comment, never the `pistas`, which give away the answers. The three failed sends that make it give up
are logged as `AGE_ANNOUNCE_FAILED`. Dates are UTC on both sides (`UTC_TIMESTAMP(3)` in PHP).

The page: 5 questions about childhood and present-day habits drawn from
`age_questions` (managed at `?route=age-questions`), free-text answers, and Gemini estimates the
visitor's age and teases them. `AgeQuizController` serves both sides on the same path — GET draws
5 + 2 spares (for "trocar pergunta") and stores their ids in the PHP session; POST takes JSON,
accepts only ids from that session, and re-reads the question texts from the DB rather than trusting
the client. `GeminiClient` is a plain `curl` REST call with the bot's `GEMINI_API_KEY`/`GEMINI_MODEL`,
asking for a `responseSchema` JSON (`idade`, `comentario`, `pistas`) so the page builds the
"Sua idade é XX anos..." sentence itself. Answers go in the prompt as a JSON array marked as data,
and the system instruction tells Gemini to tease manipulation attempts instead of obeying them.
`age_guesses` holds one row per attempt (sha256 of `REMOTE_ADDR` + estimated age, never the answers)
and is the rate limit: 5 per IP per hour and 60 overall per hour, protecting the Gemini quota. The
row is inserted *before* the call, so a failing Gemini still counts. If the site ever sits behind a
reverse proxy, `REMOTE_ADDR` becomes the proxy's and the per-IP limit turns global.

**Folhas integration (`/folhas`)**
`folhas` is a separate CodeIgniter app (book club) whose schema lives in the same MariaDB server;
`FolhasSync` reaches it with raw SQL on `` `FOLHAS_DB_NAME`.users `` through the bot's own Prisma
connection — no second connection, nothing in `schema.prisma`. Commands work only in `FOLHAS_GROUP_ID` (or
`DEV_GROUP_ID` for testing); bare `/folhas` lists the options. `/folhas votacao` (any member) reads
the newest `voting_sessions` row with `status='active'` and counts `book_votes` per suggestion, the
same query as folhas's `getSessionSuggestionsWithStats()`. Member sync is admin-only: `/folhas status`
previews, `/folhas atualizar` writes, in one transaction. Group members without a user are inserted (`role=user`, `must_change_password=1`,
`FOLHAS_DEFAULT_PASSWORD` hashed with `bcryptjs` and the prefix rewritten `$2b$`→`$2y$` for PHP);
soft-deleted users back in the group get `deleted_at = NULL`; active users gone from the group get
`deleted_at = NOW()` — folhas's own soft delete, which its login and `AuthFilter` already honor.
Folhas admins and user id 1 are never deactivated. `folhas.users.phone` has no country code (it comes
from `countries.code`, longest prefix wins), and Brazilian numbers are matched on DDD + last 8 digits
because WhatsApp still reports old accounts without the ninth digit. `@lid` participants are resolved
with `getContactLidAndPhone`; if any stays unresolved, **no one is deactivated** in that run — the
unknown participant could be an existing user.

**Proxy pool and `/video` / `/musica`**
Both commands shell out to `yt-dlp` (and `ffmpeg` for merging / mp3) — neither is installed by the
deploy workflow, so they must exist on the server. Every request goes through free proxies stored in
`proxies` (`url` = scheme + host, `port`, `active`, `success`, `fails`); the initial list was seeded
by the `seed_proxies` migration and new lists are pasted into the gestao panel (`?route=proxies`).
`ProxyPool.pickCandidates()` returns 10: the 5 best by `success - fails` (ties by lowest `id`), then
5 random ones with `fails = 0` — that second half is how untested proxies get discovered. A proxy
with 3 fails and no success ever is set `active = false` inside `recordFail`.
`MediaDownloader` probes all 10 in parallel (metadata only) and stops as soon as 3 answer — the
probes still pending are aborted without a fail, since slow is not dead — then downloads
sequentially through the ones that answered. Only a finished download counts as `success`. Not every failure is the proxy's
fault: errors matching `CONTENT_ERROR_PATTERN` (private, removed, unsupported URL), a duration over
the limit (5 min video / 10 min audio) or a file over 16 MB stop the request **without** touching the
counters. "Sign in to confirm you're not a bot" is the opposite — the proxy's IP is blocked, so it
counts as a fail. Video uses `-f bv[filesize<11M]+ba/bv+ba/b` (the size cap drops the resolution until a 5-minute
video fits in 16 MB), not `bv*`: YouTube's combined format 18 answers 403 on
download even without a proxy. Downloads are serialized (one at a time, 3 waiting) because each one
already spawns 10 `yt-dlp` processes for the probe. URLs pointing at localhost/private IPs are
refused before `yt-dlp` runs.

**HTTP ingest API**
An Express server (`startIngestServer`) listens on `HTTP_INGEST_PORT` (default 5000) and accepts `POST /` with `{ key, message }` to send a message to `HTTP_INGEST_GROUP_ID`. All other routes return 404 with an empty body to avoid fingerprinting.

**CI/CD**
Pushes to `master` trigger `.github/workflows/deploy.yml`, which SSHs into the production server, runs `git pull`, `npm install`, `npx prisma generate`, `npx prisma migrate deploy`, and then `pm2 startOrReload ecosystem.config.js --update-env` to bring up both processes.

The first deploy after the analyzer split needs a one-time `pm2 delete bootwhats` on the server:
the old single-app entry was created with `pm2 start index.js --name bootwhats` and would otherwise
linger alongside the ones from `ecosystem.config.js`.

## Key environment variables

See `.env_example` for all options. Critical ones:
- `DATABASE_URL` — MariaDB connection string (required; bot won't start without it)
- `BOOT_NUMBER` — the bot's own WhatsApp number (used so LlamaResponder can detect replies to itself)
- `GEMINI_API_KEY` / `GEMINI_MODEL` — for the `/oraculo` command
- `TRANSLATE_API_KEY` — Google Cloud Translation key used by `/pokemon` and `/forca pokemon` to translate
  Pokédex descriptions; without it they stay in English
- `LLAMA_ENABLED`, `LLAMA_ENDPOINT`, `LLAMA_MODEL` — for the @mention responder
- `DEV_GROUP_ID` / `APP_ENV` — dev isolation
- `NSFW_EVIDENCE_DIR` — where deleted media evidence is saved (default `./storage/deleted-media`)
- `MAX_COMMANDS_PER_MINUTE` — per-user rate limit (default 3 per 2-minute window). Dice rolls
  (`/d`, `/2d6`…) and the admin-only `protected` commands are exempt and don't count toward it
- `DIO_UNLIMITED_NUMBERS` — comma-separated phone numbers (with country code) exempt from `/dio`'s
  3-per-day limit; matched against every identity `collectAuthorIdentities` finds (phone and LID).
  The general `MAX_COMMANDS_PER_MINUTE` limit still applies to them
- `POKEMON_COOLDOWN_MS` / `POKEMON_TIMEOUT_MS` — per-player wait between guesses (default 15 s) and
  expiry of a `/pokemon` match (default 10 min)
- `LETRECO_COOLDOWN_MS` / `LETRECO_TIMEOUT_MS` — same-player wait (default 60 s) and idle expiry of a
  letreco match (default 6 h); both exist so the rules can be exercised without waiting
- `FOLHAS_GROUP_ID` / `FOLHAS_DB_NAME` / `FOLHAS_DEFAULT_PASSWORD` — `/folhas` sync target group,
  folhas schema name (default `folhas`) and initial password (min. 6 chars) for users it creates
- `IMAGE_ANALYSIS_MODE` — `queue` (default) or `inline` to analyze inside the bot process
- `MEDIA_SPOOL_DIR` — where the bot parks downloaded media until the worker consumes it
- `GOOGLE_VISION_API_KEY` — SafeSearch second opinion; without it nothing above the gate is decided
- `STATUS_API_KEY` — unlocks the detailed `/status` JSON of the panel; empty = public mode only
- `SITE_URL` — public address of the site, used in the `/minhaidade` link (default `https://diogenes.ia.br`)
- `PM2_BIN` — PM2 executable used by the panel's system page; empty = newest one found under nvm
- `WATCHDOG_INTERVAL_MS` — how often the watchdog checks `getState()` (default 3 min, was a fixed 10)

## Node version

Node.js 22 LTS is required (pinned in `.node-version`). Note that `@tensorflow/tfjs-node` may break on Node 24+.
