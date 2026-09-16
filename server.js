/**
 * ============================================================================
 *  HOW THIS FILE IS ORGANISED — READ THIS FIRST (esp. if you are an agent
 *  picking this project up cold). The original status/changelog blocks
 *  follow immediately below and are still accurate; this block explains the
 *  STRUCTURE those changes live in, and the rules any future edit must obey.
 * ============================================================================
 *
 *  Two sets of principles govern this codebase. They are applied in order:
 *  ponytail first (decides WHETHER code should exist), then the house
 *  modularity rules (decide WHERE it goes once it must exist).
 *
 *  --------------------------------------------------------------------------
 *  1. PONYTAIL — "stop at the first rung that holds"  (https://ponytail.dev/)
 *  --------------------------------------------------------------------------
 *  Before writing anything, walk this ladder from the top and STOP at the
 *  first rung that solves the problem. Do not climb past a rung that works.
 *
 *      1. Does this need to exist? Speculative need = skip it. (YAGNI)
 *      2. Already in this codebase? Reuse the helper/util/pattern here.
 *      3. Does the standard library do it? Use it.
 *      4. Native platform feature covers it? Use that over a library.
 *      5. Already-installed dependency solves it? Use it. Add no new one.
 *      6. Can it be one line? One line.
 *      7. Only then: the minimum code that works.
 *
 *  In practice, for this file:
 *    - Rung 1 is why there is still no worker_threads split, no query
 *      builder, no ORM, no plugin system, and no config framework. Each was
 *      considered and skipped as speculative. If you are tempted to add
 *      one, the burden is on the concrete failure it fixes TODAY.
 *    - Rung 2 is why SECTION 1B exists at all: if the thing you need is a
 *      retry, a timeout, a bounded stringify, a batched DB write, a rate
 *      limit, a progress-tracked download, or a streamed parse, it is
 *      ALREADY THERE. Look before you write. Four near-identical Scryfall
 *      sync pipelines, two near-identical archive patchers, two
 *      near-identical rate limiters and nine hand-rolled batch loops were
 *      collapsed into single reusable pieces on exactly this rung.
 *    - Rung 3/4 is why there is no dotenv (process.env), no uuid package
 *      (a regex), no lodash (Object/Array natives), no axios (global
 *      fetch), no p-limit (RateLimiter, 20 lines), no glob (fs.readdir),
 *      and no date library (toISOString().split('T')[0]).
 *    - Rung 5 is why gzip/JSONL/hashing all go through node:zlib,
 *      node:readline and node:crypto rather than anything new, and why
 *      better-sqlite3 does the heavy lifting (windows, FTS5, JSON1,
 *      registered scalar functions) instead of JS post-processing.
 *    - Rung 7 is the ceiling, not the target. Reaching it means every rung
 *      above genuinely failed.
 *
 *  --------------------------------------------------------------------------
 *  2. HOUSE MODULARITY RULES — function first, class only when forced
 *  --------------------------------------------------------------------------
 *  a) DEFAULT TO A STANDALONE FUNCTION. One job, arguments in, value out,
 *     no hidden coupling. The test that matters: could this be copied into
 *     an unrelated project tomorrow and still work? If yes, it belongs in
 *     SECTION 1B and must stay clean of project specifics.
 *  b) PROMOTE TO A CLASS ONLY WHEN A SINGLE FUNCTION GENUINELY CANNOT DO
 *     THE JOB — i.e. the work needs several functions that share mutable
 *     state or must call each other. Then, and only then, group them into
 *     a class so that state is contextualised and owned rather than
 *     scattered across module-level `let`s. That is what SECTION 1C is.
 *  c) A CLASS IS NOT A NAMESPACE. Two functions that merely sit near each
 *     other topically stay two functions. getSyncState/setSyncState are
 *     deliberately NOT a class: neither calls the other, neither holds
 *     state, so wrapping them would add a layer and buy nothing (rung 1).
 *     Resist the urge to "tidy" them into one.
 *  d) NO NEW DEPENDENCIES. The dependency list is blessed/express/
 *     better-sqlite3/JSONStream and node builtins. That is the whole
 *     budget. Everything else is written here, small, and owned.
 *  e) EVERY PIECE IN 1B/1C IS DESIGNED TO LEAVE. They are written to be
 *     lifted straight out into the next project, which is the entire point
 *     of building them this way: the toolbox accumulates across projects
 *     instead of being rewritten per project.
 *
 *  --------------------------------------------------------------------------
 *  3. WHERE THINGS LIVE
 *  --------------------------------------------------------------------------
 *  SECTION 0   Supervisor/worker split (process-level resilience).
 *  SECTION 1   Configuration — every tunable constant, one place.
 *  SECTION 1B  GENERIC TOOLBOX. Pure, portable, zero project knowledge.
 *              sleep, formatBytes, todayStamp, firstValue, settleOnce,
 *              withTimeout, pauseFlushResume, retryAsync,
 *              safeStringifyBounded, dirTotalBytes, fileSha256,
 *              downloadAtomic, streamJsonPath, streamJsonlGz.
 *  SECTION 1C  STATEFUL PRIMITIVES (classes). Each exists because its job
 *              needs several co-operating functions over shared state:
 *              AsyncMutex, RateLimiter, BatchWriter, TransferMonitor,
 *              JsonlLedger, LogRing.
 *  SECTION 2+  Project-specific code. Original numbering is preserved
 *              because the changelog below cross-references it by number.
 *
 *  --------------------------------------------------------------------------
 *  4. RULES THAT OVERRIDE TIDINESS (do not "simplify" these away)
 *  --------------------------------------------------------------------------
 *  - NOTHING MAY THROW OUT OF A STREAM CALLBACK. streamJsonPath and
 *    streamJsonlGz enforce this centrally now; a raw stream.on('data')
 *    handler written by hand must re-implement it. See the resilience
 *    notes in the block below for the real hang this prevents.
 *  - THE WEBSERVER BINDS FIRST. start() calls app.listen() before any slow
 *    work. This regressed twice and caused a ~15 minute dead boot both
 *    times. Background work goes in the chain after listen(), never before.
 *  - EVERY BULK MUTATION GOES THROUGH withSnapshotGuard. Single-row writes
 *    go through withWriteLock. Neither is optional.
 *  - DOWNLOADS ARE ATOMIC (.part -> verify -> rename). Always.
 *  - The ManaPool ledger is the only irreplaceable artefact this project
 *    produces. Treat any change near it with suspicion.
 * ============================================================================
 */
/**
 * ============================================================================
 *  GIT PUSH SUMMARY (latest commit — write a real commit message from this)
 * ============================================================================
 *  feat(persistence): survive restarts with actual memory; permanent
 *  ManaPool sales ledger independent of the database
 *
 *  - Stats permanence: lifetime counters (totalRequests, cacheHits/Misses,
 *    snapshotsTaken, rollbacksPerformed, healActionsTaken, patchedFromBackup,
 *    cardsEnrichedThisSession) and lastAuditAt/lastAuditStatus are now
 *    persisted as one JSON blob in sync_state (STATS_SNAPSHOT_KEY), written
 *    every 30s (STATS_PERSIST_INTERVAL_MS) plus on every shutdown path
 *    (graceful SIGINT/SIGTERM AND the emergencyExit crash handler), and
 *    restored at boot via loadStatsSnapshot() before the TUI/API ever
 *    display anything. lastMtgjsonSyncAt/lastManapoolSyncAt/
 *    lastScryfallSyncAt were ALREADY being written to sync_state on every
 *    sync but never read back — one-line fix, same function. Deliberately
 *    NOT persisted: rps/peakRps/status2xx/4xx/5xx/requestRing — those
 *    describe live traffic right now, resetting them on restart is
 *    correct, not a bug.
 *  - Permanent ManaPool sales ledger: every genuinely NEW sale row
 *    (ON CONFLICT(id) DO NOTHING actually inserted, not a dupe) is now also
 *    appended as one line of JSON to backup/ManaPool/all_sales_ledger.jsonl
 *    (appendToManapoolLedger), completely independent of the SQLite
 *    database. This is the answer to "once a sale rolls off ManaPool's
 *    window it's gone forever" — the DB was the only copy before this;
 *    now there are two, and the second doesn't share a failure mode with
 *    the first. restoreManapoolFromLedger() rebuilds manapool_sales
 *    straight from the ledger (same conflict-safe insert, purely
 *    additive) and is wired into rehydrateFromBackups() as a last-resort
 *    path when the live table is found empty.
 *  - Also caught and re-fixed a REGRESSION: an intermediate edit to this
 *    file had put `await rehydrateFromBackups()` back in front of
 *    app.listen() — the exact ~15-minute-boot bug fixed once already.
 *    Restored: webserver binds first, everything else (rehydration, the
 *    generic-back photo fetch, self-audit, all sync pipelines) runs
 *    afterward in a background chain.
 *  Files touched: server.js only.
 * ============================================================================
 */

/**
 * ============================================================================
 *  CHANGELOG / STATUS — read this first if picking up this file cold
 * ============================================================================
 *  ORIGINAL GOAL: a single-file, self-hosted, self-healing MTG card database
 *  that aggregates MTGJSON + ManaPool (sales history) + Scryfall (full card
 *  data, rulings, Tagger tags) into one SQLite DB keyed by scryfall_id, with
 *  a Scryfall-syntax search API, comprehensive TUI, and (eventually) a
 *  matching frontend. Must survive crashes/reboots/corrupt downloads
 *  indefinitely without manual intervention.
 *
 *  MOST RECENT FIXES (confirmed via live user testing, newest first):
 *  - [FIXED, CONFIRMED BROKEN VIA LIVE TESTING] The "real card back photo"
 *    feature below shipped with a genuinely broken URL: it built an image
 *    request from a card's `card_back_id` (0aeebaf5-8c7d-4636-9e82-8c27447861f7)
 *    using the same SCRYFALL_IMG_BASE/type/face/d1/d2/id.jpg path used for
 *    real card images. That ID identifies the *back design*, not a
 *    fetchable image on Scryfall's per-card CDN — every request 404'd, so
 *    every single-faced card silently kept showing the SVG placeholder
 *    (confirmed live: user checked Sol Ring's own Card Back ID and it
 *    matched, but the flip still showed the SVG). Replaced with
 *    GENERIC_CARD_BACK_PHOTO_URLS, a short list of actual direct image
 *    URLs (Scryfall's own documented "no back face" fallback asset first,
 *    a known photo mirror as backup), tried in order until one downloads —
 *    see ensureGenericCardBackPhoto() in Section 8. None of these were
 *    fetch-verified from inside this sandbox (network tooling here has its
 *    own bot-detection separate from this server's own runtime fetch), so
 *    if the symptom recurs, check vLog's CACHE_ERR output at boot — it now
 *    logs every URL tried and why each one failed.
 *  - [ADDED] Colorised live log endpoint: vLog() now also appends every
 *    event to an in-memory ring buffer (recentLogEntries, capped at
 *    LOG_BUFFER_MAX entries) tagged with the same {color-fg} bucket it
 *    already computes for the TUI. `GET /api/log` returns that buffer as
 *    JSON (supports ?since=<id> for incremental polling); `GET /log` is a
 *    small self-contained HTML page that polls /api/log and renders it
 *    dark-terminal-style with the exact same color-per-tag scheme as the
 *    blessed TUI log panel, auto-scrolling to the latest line. Buffer is
 *    in-memory only (bounded, resets on restart) — audit_log (Section 4)
 *    remains the durable, restart-safe record; this is the "watch it live
 *    without SSHing into the TUI" view.
 *  - [ADDED] Generic single-faced card back is now a real photo instead of
 *    a drawn SVG: ensureGenericCardBackPhoto() downloads a real photo of
 *    the standard Magic card back once (see GENERIC_CARD_BACK_PHOTO_URLS —
 *    and the fix entry directly above for why this isn't Scryfall-ID-based
 *    anymore), caches it to disk, and every place that used to serve
 *    GENERIC_CARD_BACK_PATH (the SVG) now serves the real photo whenever
 *    it downloaded successfully. The hand-drawn SVG is kept as-is and
 *    still generated on boot, but is now strictly the last-resort fallback
 *    (photo download failed / not yet completed) rather than the default —
 *    see ensureGenericCardBack() in Section 8 (image cache) for the
 *    fallback chain.
 *  - [FIXED] Card flip was fade-swap-based and raced the image load,
 *    frequently showing no visible change ("just flashes"); replaced with
 *    a real two-face CSS 3D flip (see GIT PUSH SUMMARY above for detail).
 *    Also re-added the layout-based short-circuit so non-double-faced
 *    cards' back face never hits the network — necessary now that both
 *    faces load unconditionally on every card view, not just on click.
 *  - [FIXED, CRITICAL] Boot took up to ~15 minutes before the web UI/API
 *    was reachable at all — see full entry further down.
 *
 *  EARLIER FIXES (confirmed via live user testing, not just theory):
 *  - [FIXED] Scryfall bulk sync was 100% broken: used `download_uri` (field
 *    doesn't exist) instead of `jsonl_download_uri`, and assumed a plain
 *    JSON array instead of the real format (gzip'd JSONL). Rewrote as a
 *    generic streamJsonlGz() helper used by all four Scryfall bulk types.
 *  - [FIXED] Fake/guessed Tagger GraphQL endpoint (tagger.scryfall.com/
 *    graphql) does not exist — replaced with the REAL official bulk-data
 *    types `oracle_tags` and `art_tags`, joined at query time via
 *    oracle_id/illustration_id (see oracle_tags/illustration_tags tables).
 *  - [FIXED] ManaPool dedup bug: a composite UNIQUE index on
 *    (scryfall_id,date,price,condition,foil,quantity,language) silently
 *    discarded genuinely-distinct sales that happened to share every
 *    tracked value (e.g. two line items in one batch at the same
 *    timestamp) — this showed up as "finding dupes on a fresh run" and was
 *    real data loss. Conflict resolution is now on the `id` primary key
 *    alone, with an occurrence counter folded into the hash to disambiguate
 *    genuinely-simultaneous sales while still deduping cleanly on re-parse
 *    of the same file.
 *  - [FIXED] import_audit.expected_row_total used MAX() to accumulate
 *    across audits, so one stale inflated value (from before the dedup fix
 *    above) could never self-correct and triggered a full ManaPool
 *    re-ingest on every single audit cycle forever. Now overwrites with the
 *    current run's value directly.
 *  - [FIXED] Search was pure boolean filtering with alphabetical ordering —
 *    "avacyn" or "sol ring" surfaced unrelated alphabetically-early matches
 *    above the actual card. Reworked: consecutive bare words are grouped
 *    into one phrase, matched via FTS5 PREFIX search per word (narrow
 *    "fuzzy" — liliana matches liliana's, never frederick), and results
 *    default to relevance ordering (exact name > name starts-with > name
 *    contains > everything else) instead of alphabetical when no explicit
 *    order: is given. Price sort (order:usd/eur) now pushes NULL prices
 *    last regardless of direction instead of interleaving them.
 *  - [FIXED] TUI freezing for 5+ real seconds during big ingests: batch
 *    transactions are now run via pauseFlushResume() (generic helper),
 *    which pauses the source stream, runs the transaction, and resumes on
 *    the next tick — giving the 1s TUI redraw and HTTP requests a real
 *    chance to interleave instead of one giant synchronous block.
 *  - [FIXED] Removed noisy MANAPOOL_DEBUG sample-entry dump (was spamming
 *    the log panel every run now that the file format is confirmed).
 *  - [ADDED] retryAsync() generic backoff-retry wrapper applied to MTGJSON/
 *    ManaPool/Scryfall downloads, to survive transient "terminated"/network
 *    blip failures without waiting a full 24h for the next cycle.
 *
 *  STILL OUTSTANDING / NOT DONE (priority order set by the user):
 *  - [DONE] Stats permanence + permanent ManaPool sales ledger — see GIT
 *    PUSH SUMMARY at the very top of this file for full detail.
 *  - [DONE] Disk space budget worker (Section 8B): total footprint capped
 *    at DISK_BUDGET_TOTAL_BYTES (env DISK_BUDGET_GB, default 8GB), split
 *    DISK_BUDGET_CACHE_PERCENT (env, default 40%) to the image cache and
 *    the rest to MTGJSON/ManaPool/Scryfall archives + DB snapshots
 *    combined. Runs on its own DISK_AUDIT_INTERVAL_MS loop (default 5m).
 *    Archive pool culls strictly oldest-first (snapshot files and dated
 *    backup folders mixed into one age-sorted list), always keeping at
 *    least the single newest snapshot and the single newest dated folder
 *    per source so self-healing/rehydration never loses its last resort.
 *    Image cache pool culls by USAGE, not age — see next item.
 *  - [DONE] Usage-weighted image cache eviction: image_cache gained
 *    hit_count/last_hit_at, incremented only when an image is actually
 *    served to a live request (recordImageHit — never on opportunistic
 *    background preload, so a never-viewed preloaded image stays at 0 and
 *    is first to go). The disk budget worker culls lowest hit_count first,
 *    oldest last_hit_at as tiebreaker, regardless of how recently a file
 *    landed on disk — a popular old image survives over an unpopular new
 *    one.
 *  - [TOP PRIORITY, IN PROGRESS] Full Scryfall grammar coverage. This pass
 *    added: !exact-name matching, real m:/mana: symbol-multiset matching
 *    (via a registered MANA_MATCH SQL function, replacing a naive exact-
 *    string check), devotion:, produces:, indicator: (two new color-mask
 *    columns), ft:/flavor: text search, unique:cards/art/prints properly
 *    implemented via a ROW_NUMBER() window (was parsed but silently
 *    ignored before), and a dozen more is: flags (dfc/mdfc/paper/arena/
 *    mtgo/digital/funny/extra/colorless/multicolor). Still not covered:
 *    regex oracle search, function:, include:extras, cube:/in:/new:/
 *    prefer: — see Section 15's doc comment for the exact current list.
 *  - [DONE THIS ROUND] Double-faced card images: image_cache now keyed by
 *    (scryfall_id, type, face) — required a table-rebuild migration since
 *    SQLite can't ALTER a primary key in place (existing rows assumed
 *    'front', the only kind ever cached before). On ANY image touch (hit
 *    or miss), a background low-priority pass (queueImagePreload) fills in
 *    every other size for the front face, plus every size for the back
 *    face if the card's layout is genuinely double-faced (transform/
 *    modal_dfc/double_faced_token/reversible_card — checked against real
 *    layout data, not guessed). Background fetches share the same rate
 *    limiter as on-demand fetches but sit in a separate low-priority queue
 *    that only gets a slot once the urgent queue is empty, so a live
 *    request can never be delayed by opportunistic preloading. Route is
 *    `/cache/:id/:type.jpg?face=back` (defaults to front).
 *  - [FIXED THIS ROUND, not grammar-related] ManaPool completeness audit
 *    was comparing live rows WHERE source_date=today against an expected
 *    total — but a sale re-seen in today's rolling window keeps its
 *    ORIGINAL source_date forever (correct dedup behavior), so this
 *    comparison was permanently, falsely convinced data had gone missing
 *    and re-ingested the same file on every audit cycle. Replaced with a
 *    global high-water-mark check (total row count should only grow; a
 *    meaningful drop below the historical max is the real signal).
 *  - [VERY LOW PRIORITY] Real worker_threads split (frontend/HTTP vs. DB
 *    ingest on separate threads) — not needed yet per explicit user
 *    direction; cooperative yielding (pauseFlushResume) already keeps the
 *    event loop responsive, which was the actual reported problem.
 *  - [ ] New matching frontend (index.html) reflecting the current API
 *    shapes, with a full "intelligence panel" showing every stored field
 *    per card in sections — user's own index.html already covers a good
 *    chunk of this; no ground-up rewrite has been done.
 *  - [ ] Express/TUI given deliberate priority over ingest CPU time beyond
 *    what cooperative yielding already provides.
 *  - [ ] Class-based/DRY refactor of the codebase per the user's stated
 *    "generic function -> class when grouping is needed" preference — only
 *    partially applied (AsyncMutex, retryAsync, streamJsonlGz,
 *    pauseFlushResume are the generic pieces so far).
 *  - [ ] /log viewer is intentionally basic (poll-based, in-memory only,
 *    no tag/level filtering, no persistence across restarts). If it turns
 *    out to matter, upgrade path is: swap polling for SSE/WebSocket push,
 *    and/or back it with audit_log (already durable) instead of the
 *    in-memory ring buffer for history that survives a restart.
 *
 *  If you are a different model/session picking this up: the code compiles
 *  (`node --check server.js` passes) and the search/parsing logic has been
 *  unit-tested in isolation (see the conversation this file came from for
 *  the exact test harnesses used), but there is NO live end-to-end test
 *  against real MTGJSON/ManaPool/Scryfall data in this environment (no
 *  network access during development) — treat "compiles and passes offline
 *  logic tests" as the actual confidence level, not "verified working in
 *  production."
 * ============================================================================
 */

/**
 * ============================================================================
 *  MTG ORACLE DAEMON v4.0 — "BEDROCK" EDITION
 * ============================================================================
 *  A single-file, self-healing, self-sustaining Magic: The Gathering card
 *  database, price-history cache, and image proxy — designed to be run once
 *  and never think about again: `node server.js` and it should populate
 *  itself, keep itself in sync, and repair itself indefinitely, across any
 *  number of crashes, power outages, corrupt downloads, or partial writes.
 *
 *  Data sources:
 *    - MTGJSON AllPrintings.json     (canonical multi-source card data)
 *    - ManaPool singles.json.gz      (rolling recent-sales + live listing data)
 *    - Scryfall Bulk Data            (default-cards jsonl.gz — near-total card metadata)
 *    - Scryfall Rulings bulk data    (official rulings text per card)
 *    - Scryfall single-card API      (lazy per-card enrichment + slow full audit)
 *    - Scryfall image CDN            (card art, cached to disk by Scryfall ID)
 *    - Scryfall Tagger data          (oracle_tags/art_tags official bulk types)

 *
 *  --------------------------------------------------------------------------
 *  RESILIENCE ARCHITECTURE (read this before touching the code)
 *  --------------------------------------------------------------------------
 *  1. SUPERVISOR / WORKER SPLIT. The process that the user runs is a tiny,
 *     dumb supervisor that forks a worker (this same file, re-invoked with
 *     an env flag) and watches it. If the worker crashes OR hangs (detected
 *     via a heartbeat the worker sends every few seconds), the supervisor
 *     kills it and restarts it with exponential backoff, forever. This
 *     exists specifically because a single missed edge case deep in a
 *     parsing pipeline should never require the user to notice and manually
 *     restart anything.
 *  2. NOTHING IS ALLOWED TO THROW OUT OF AN EVENT-STREAM CALLBACK. Every
 *     single `stream.on('data', ...)` handler in this file is wrapped in a
 *     try/catch that logs-and-skips the offending record. A record-level
 *     throw escaping a stream callback is exactly what caused a real
 *     documented hang in a prior version (a malformed/corrupt-archive record
 *     threw inside a JSONStream 'data' handler, which silently killed the
 *     stream's internal read loop without ever firing 'error' or 'end' —
 *     leaving the enclosing Promise pending forever, which in turn hung the
 *     boot sequence with zero further log output). The supervisor's
 *     heartbeat watchdog is the last line of defense; this per-record
 *     try/catch is the actual fix.
 *  3. EVERY SOURCE DOWNLOAD IS WRITTEN TO A `.part` TEMP FILE, VERIFIED, THEN
 *     ATOMICALLY RENAMED into place. A process death mid-download can never
 *     leave a truncated file sitting at a path that a later boot mistakes
 *     for "already downloaded, safe to reuse."
 *  4. EVERY BULK DATABASE MUTATION IS SERIALIZED BEHIND A SINGLE ASYNC
 *     MUTEX AND WRAPPED IN A HOT ON-DISK SNAPSHOT. If a guarded mutation
 *     throws for ANY reason, the most recent snapshot is restored. If THAT
 *     restore itself fails (a corrupt snapshot file), the next-oldest
 *     retained snapshot is tried, cascading backwards through the retained
 *     ring, before finally falling back to a brand-new empty database plus
 *     a full rehydration pass from local backup archives. See the "risk vs.
 *     complexity" note near AsyncMutex for why a single global mutex was
 *     chosen over fully concurrent multi-writer access.
 *  5. EVERY RAW SOURCE PAYLOAD IS ARCHIVED BEFORE IT IS EVER PARSED — this
 *     was true in earlier versions and remains true here. ManaPool's daily
 *     rolling window is the one irreplaceable dataset (there is no way to
 *     re-fetch a day that has passed), so it is archived byte-for-byte,
 *     uncompressed, per calendar day, before a single record is touched.
 *  6. IMPORT COMPLETENESS IS AUDITED, NOT ASSUMED. After every ManaPool
 *     ingest, the daemon independently re-counts the raw archive file's
 *     top-level entries and compares that number against what was actually
 *     processed. A mismatch (partial download, parser abort, prior
 *     mid-rollback data loss, anything) is flagged, logged, and triggers an
 *     automatic re-ingest from the local archive — and only a fresh
 *     re-download if the local archive itself turns out to be incomplete.
 *  7. SCRYFALL DATA COVERAGE IS TREATED AS A CONTINUOUS BACKGROUND JOB, NOT
 *     A ONE-SHOT SYNC. Scryfall's bulk data fills nearly every field on
 *     first sync; anything still missing (or any card that only exists via
 *     MTGJSON and hasn't been cross-referenced yet) is queued for lazy,
 *     rate-limited, per-card enrichment — triggered opportunistically on
 *     image requests, and swept exhaustively (at a deliberately low,
 *     polite rate) by a permanent background trickle worker.
 * ============================================================================
 */

'use strict';

// ============================================================================
// SECTION 0: SUPERVISOR / WORKER SPLIT
// ============================================================================
// Node wraps every CommonJS module body in a function, so a top-level
// `return` here is legal and simply means "the supervisor process does not
// execute anything below this block." The worker (forked with
// MTG_SUPERVISED=1) falls through and runs the entire rest of the file
// exactly as it would have without a supervisor at all.
const IS_SUPERVISED = process.env.MTG_SUPERVISED === '1';

if (!IS_SUPERVISED) {
    const { fork } = require('child_process');

    /**
     * Forks a child process and keeps it alive forever: restarts it with
     * exponential backoff on any crash, and force-kills it if it stops
     * sending heartbeats (a HANG, which a plain 'exit' listener can never
     * detect on its own).
     *
     * CLASS, not functions (house rule b): spawn / arm-watchdog / clear-
     * watchdog / the exit handler all read and write the same backoff,
     * child handle, heartbeat timestamp and shutdown flag. Split into bare
     * functions they would need five module-level `let`s between them,
     * which is precisely the coupling a class exists to own. Nothing in
     * here is MTG-specific — it takes a script path and a few timings, so
     * it lifts straight into any other project that forks a worker.
     */
    class Supervisor {
        constructor(scriptPath, argv, {
            env = {},
            backoffMinMs = 2000,
            backoffMaxMs = 30000,
            heartbeatTimeoutMs = 60000,   // once alive, worker must ping at least this often
            bootGraceMs = 300000,         // first boot may involve multi-GB downloads — be patient
            pollMs = 5000,
            forceKillAfterMs = 10000,
        } = {}) {
            Object.assign(this, { scriptPath, argv, env, backoffMinMs, backoffMaxMs, heartbeatTimeoutMs, bootGraceMs, pollMs, forceKillAfterMs });
            this.backoff = backoffMinMs;
            this.child = null;
            this.watchdog = null;
            this.intentionalShutdown = false;
            this.restartCount = 0;
            this.lastHeartbeatAt = Date.now();
            this.bootStartedAt = Date.now();
        }

        log(msg) {
            const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
            console.log(`[${ts}] [SUPERVISOR] ${msg}`);
        }

        clearWatchdog() {
            if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
        }

        armWatchdog() {
            this.clearWatchdog();
            this.watchdog = setInterval(() => {
                // The allowance shrinks from bootGraceMs down to heartbeatTimeoutMs
                // as boot progresses, so a slow first sync is tolerated while a
                // steady-state hang is still caught within a minute.
                const grace = Math.max(this.heartbeatTimeoutMs, this.bootGraceMs - (Date.now() - this.bootStartedAt));
                const silentFor = Date.now() - this.lastHeartbeatAt;
                if (silentFor <= grace) return;
                this.log(`No heartbeat from worker (PID ${this.child && this.child.pid}) in ${Math.round(silentFor / 1000)}s (allowed ${Math.round(grace / 1000)}s) — assuming HANG. Force-killing.`);
                this.kill('SIGKILL');
            }, this.pollMs);
        }

        kill(signal) {
            try { if (this.child) this.child.kill(signal); } catch (e) { /* best effort */ }
        }

        spawn() {
            this.bootStartedAt = Date.now();
            this.lastHeartbeatAt = Date.now();
            this.log(`Launching worker (attempt #${this.restartCount + 1})...`);

            try {
                this.child = fork(this.scriptPath, this.argv, {
                    env: { ...process.env, ...this.env },
                    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
                });
            } catch (err) {
                this.log(`FATAL: could not even fork the worker process: ${err.message}. Retrying in ${this.backoff}ms.`);
                setTimeout(() => this.spawn(), this.backoff);
                this.backoff = Math.min(this.backoffMaxMs, this.backoff * 2);
                return;
            }

            this.restartCount++;
            this.log(`Worker launched with PID ${this.child.pid}.`);

            this.child.on('message', (msg) => {
                if (!msg || typeof msg !== 'object') return;
                if (msg.type === 'heartbeat') this.lastHeartbeatAt = Date.now();
                else if (msg.type === 'shutdown-intentional') this.intentionalShutdown = true;
                else if (msg.type === 'ready') this.backoff = this.backoffMinMs;
            });
            this.child.on('error', (err) => this.log(`Worker process error: ${err.message}`));
            this.child.on('exit', (code, signal) => {
                this.clearWatchdog();
                if (this.intentionalShutdown) {
                    this.log(`Worker exited intentionally (code=${code} signal=${signal}). Supervisor exiting too. Goodbye.`);
                    process.exit(0);
                    return;
                }
                this.log(`Worker exited unexpectedly (code=${code} signal=${signal}). Restarting in ${this.backoff}ms...`);
                const delay = this.backoff;
                this.backoff = Math.min(this.backoffMaxMs, this.backoff * 2);
                setTimeout(() => this.spawn(), delay);
            });

            this.armWatchdog();
        }

        /** Asks the worker to stop, then force-kills it if it doesn't. */
        requestShutdown(signal) {
            this.intentionalShutdown = true;
            if (!this.child) { process.exit(0); return; }
            this.kill(signal);
            const forceTimer = setTimeout(() => {
                this.log(`Worker did not exit within ${this.forceKillAfterMs / 1000}s of ${signal} — force-killing.`);
                this.kill('SIGKILL');
            }, this.forceKillAfterMs);
            this.child.once('exit', () => clearTimeout(forceTimer));
        }
    }

    const supervisor = new Supervisor(__filename, process.argv.slice(2), { env: { MTG_SUPERVISED: '1' } });

    process.on('SIGINT', () => {
        supervisor.log('SIGINT received — requesting graceful worker shutdown...');
        supervisor.requestShutdown('SIGINT');
    });
    process.on('SIGTERM', () => supervisor.requestShutdown('SIGTERM'));
    process.on('uncaughtException', (err) => {
        supervisor.log(`Supervisor itself hit an uncaught exception (this should never happen): ${err && err.stack}`);
    });

    supervisor.log('MTG Oracle Daemon supervisor starting. The worker will be auto-restarted on any crash or detected hang, indefinitely.');
    supervisor.spawn();
    return;
}

// ============================================================================
// Everything below this line runs ONLY inside the supervised worker process.
// ============================================================================

const blessed = require('blessed');
const express = require('express');
const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const v8 = require('v8');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const zlib = require('zlib');
const readline = require('readline');
const { pipeline } = require('stream/promises');
const { Readable, PassThrough } = require('stream');
const JSONStream = require('JSONStream');

function sendToSupervisor(msg) {
    try { if (typeof process.send === 'function') process.send(msg); } catch (e) { /* no IPC channel — fine, running unsupervised */ }
}

// ============================================================================
// SECTION 1: CONFIGURATION
// ============================================================================
const PORT = process.env.PORT || 3000;
const DISK_BUDGET_GB = process.env.DISK_BUDGET_GB || 50;
const ROOT_DIR = __dirname;
const CACHE_DIR = path.join(ROOT_DIR, 'cache');
const IMG_CACHE_DIR = path.join(CACHE_DIR, 'images');
const TMP_DIR = path.join(CACHE_DIR, 'tmp');
const BACKUP_DIR = path.join(ROOT_DIR, 'backup');
const BACKUP_MTGJSON_DIR = path.join(BACKUP_DIR, 'MTGJSON');
const BACKUP_MANAPOOL_DIR = path.join(BACKUP_DIR, 'ManaPool');
// The single most irreplaceable file this whole project produces: an
// append-only, ever-growing ledger of every genuinely NEW ManaPool sale
// ever ingested, independent of the SQLite database entirely. ManaPool's
// API only ever exposes a rolling recent-sales window per card — once a
// sale rolls off that window it can never be re-fetched from anywhere,
// so the database is the only record of it, and this ledger exists purely
// so a catastrophic database loss doesn't also mean losing sales history
// that cannot be recovered by re-downloading anything. One line of JSON
// per sale, appended as it's inserted — see appendToManapoolLedger() and
// restoreManapoolFromLedger().
const MANAPOOL_LEDGER_PATH = path.join(BACKUP_MANAPOOL_DIR, 'all_sales_ledger.jsonl');
const BACKUP_SCRYFALL_DIR = path.join(BACKUP_DIR, 'Scryfall');
const BACKUP_SNAPSHOT_DIR = path.join(BACKUP_DIR, 'snapshots');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DB_PATH = path.join(CACHE_DIR, 'cards.db');
const SNAPSHOT_MANIFEST_PATH = path.join(BACKUP_SNAPSHOT_DIR, 'manifest.json');

const MTGJSON_API = 'https://mtgjson.com/api/v5/AllPrintings.json';
const MTGJSON_SHA_API = 'https://mtgjson.com/api/v5/AllPrintings.json.sha256';
const MANAPOOL_SINGLES_GZ = 'https://storage.googleapis.com/manapool-prod-catalog/singles.json.gz';
const SCRYFALL_BULK_LIST_API = 'https://api.scryfall.com/bulk-data';
const SCRYFALL_CARD_API = 'https://api.scryfall.com/cards';
const SCRYFALL_IMG_BASE = 'https://cards.scryfall.io';
// (Tagger data is now sourced from official oracle_tags/art_tags bulk
// types — see Section 12 — not from any GraphQL endpoint.)

const MTGJSON_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MANAPOOL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SCRYFALL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SELF_HEAL_INTERVAL_MS = 60 * 60 * 1000;
const STATS_PERSIST_INTERVAL_MS = 30 * 1000;
const ENRICHMENT_TRICKLE_INTERVAL_MS = 2500;       // one lazy Scryfall single-card fetch per tick, gently
const HEARTBEAT_INTERVAL_MS = 10000;
const SNAPSHOT_RETENTION_COUNT = 10;
const AUDIT_LOG_RETENTION_ROWS = 50000;

const MTGJSON_BATCH_SIZE = 2500;
const MANAPOOL_BATCH_SIZE = 5000;
const SCRYFALL_BATCH_SIZE = 2500;
const MAX_RAW_ORDER_BYTES = 8 * 1024;
const MAX_RAW_CARD_BYTES = 48 * 1024;
const MAX_DEBUG_SAMPLE_BYTES = 600;

const IMG_MAX_CONCURRENT_FETCHES = 6;
const IMG_MIN_INTERVAL_MS = 60;
const SCRYFALL_API_MIN_INTERVAL_MS = 120;          // stay comfortably under Scryfall's ~10 req/s guidance
const SCRYFALL_API_MAX_CONCURRENT = 4;

const REQUEST_RING_SIZE = 400;
const MAX_HISTORY = 8;
const SEARCH_PAGE_SIZE = 175;                      // matches Scryfall's own page size

const DEFAULT_OP_TIMEOUT_MS = 2 * 60 * 60 * 1000;  // 2h ceiling on any single guarded pipeline run
const BOOT_REHYDRATE_TIMEOUT_MS = 20 * 60 * 1000;  // 20m ceiling on boot-time backup rehydration

// ----------------------------------------------------------------------------
// DISK SPACE BUDGET
// ----------------------------------------------------------------------------
// The daemon self-limits its total on-disk footprint to a configurable byte
// budget, split between the image cache and everything else that accumulates
// over time (MTGJSON/ManaPool/Scryfall raw archives + DB snapshots). Both
// env vars are overridable; defaults match "8GB total, 40% of that to
// images" as specified. Neither budget includes cards.db itself or the tmp
// dir — those aren't cullable accumulation, they're the live working set.
const DISK_BUDGET_TOTAL_BYTES = Math.round((parseFloat(DISK_BUDGET_GB) || 8) * 1024 * 1024 * 1024);
const DISK_BUDGET_CACHE_PERCENT = Math.min(1, Math.max(0, parseFloat(process.env.DISK_BUDGET_CACHE_PERCENT) || 0.80));
const DISK_BUDGET_CACHE_BYTES = Math.floor(DISK_BUDGET_TOTAL_BYTES * DISK_BUDGET_CACHE_PERCENT);
const DISK_BUDGET_ARCHIVE_BYTES = DISK_BUDGET_TOTAL_BYTES - DISK_BUDGET_CACHE_BYTES; // MTGJSON+ManaPool+Scryfall archives + snapshots, combined
const DISK_AUDIT_INTERVAL_MS = 5 * 60 * 1000;      // check every 5 minutes
// Cull down to 92% of budget rather than exactly 100%, so a handful of new
// files landing right after an audit doesn't immediately trip the next one —
// plain hysteresis to avoid thrashing right at the edge of the budget.
const DISK_AUDIT_TARGET_FRACTION = 0.92;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG_BATCH_SIZE = 5000;                       // oracle_tags/art_tags expand one tag object into many rows
const MANAPOOL_RETRY_DELAY_MS = 5 * 60 * 1000;     // ManaPool worker backoff after a failed cycle
const ENRICH_IDLE_STEP_MS = 10000;                 // trickle worker idle backoff step (capped at 5m)
const LOG_BUFFER_MAX = 2000;                       // in-memory ring backing GET /api/log and /log

// ============================================================================
// SECTION 1B: GENERIC TOOLBOX (pure, portable, no project knowledge)
// ============================================================================
// Everything in this section is deliberately free of MTG/daemon specifics:
// arguments in, value out, no reads of `stats`/`db`/config. Each one is
// written to be lifted straight into an unrelated project. Where a helper
// genuinely benefits from reporting progress it takes an OPTIONAL callback
// rather than reaching for this file's logger — that single extra parameter
// is what keeps it portable (see retryAsync/streamJsonlGz).
//
// Before adding anything here, walk the ponytail ladder. Most of what you
// might want is already below.
// ----------------------------------------------------------------------------

/** Promise-based delay. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Human-readable byte size. */
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/** Today as YYYY-MM-DD (UTC). Rung 3: Date does this, no date library needed. */
function todayStamp() { return new Date().toISOString().split('T')[0]; }

/** First argument that isn't null/undefined/''. Used wherever several
 *  sources might supply the same field and the first non-empty one wins. */
function firstValue(...values) {
    for (const v of values) if (v !== undefined && v !== null && v !== '') return v;
    return null;
}

/**
 * Wraps a Promise executor's resolve/reject so only the FIRST call counts.
 * Every hand-rolled stream-to-Promise bridge in this file previously
 * re-declared `let settled = false` plus a safeResolve/safeReject pair;
 * this is that pattern, once. Matters because a stream can legitimately
 * emit 'error' after 'end' (or several errors), and settling twice is
 * either a silent no-op or a crash depending on Node version.
 */
function settleOnce(resolve, reject) {
    let settled = false;
    return {
        resolve: (v) => { if (!settled) { settled = true; resolve(v); } },
        reject: (e) => { if (!settled) { settled = true; reject(e); } },
        get done() { return settled; },
    };
}

/**
 * Races a promise against a timeout so no single async operation can hang
 * forever. On timeout it rejects with a labelled error; it does NOT cancel
 * the underlying work (Node has no universal cancellation primitive), so
 * treat a timeout as "stop waiting and move on", not "that definitely
 * stopped running".
 */
function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Cooperative-yield helper for any stream/readline interface supporting
 * pause()/resume(). Call it at a batch boundary inside a synchronous
 * 'data'/'line' handler: it pauses the source, runs `flushFn`, then resumes
 * on the NEXT event-loop tick. That one-tick gap is enough for pending
 * timers (a 1s UI redraw, a heartbeat ping) and in-flight HTTP requests to
 * run, instead of a several-hundred-thousand-row ingest monopolising the
 * loop and making the process *look* hung while it is working correctly.
 */
function pauseFlushResume(stream, flushFn) {
    try { stream.pause(); } catch (e) { /* some stream-likes can't pause; proceed anyway */ }
    try {
        flushFn();
    } finally {
        setImmediate(() => { try { stream.resume(); } catch (e) { /* noop */ } });
    }
}

/**
 * Retry with exponential backoff for transient failures (network blips,
 * "terminated" socket errors on large downloads, momentary upstream 5xx).
 * `onRetry` is optional purely so this stays portable — this project passes
 * its logger, another project can pass nothing.
 */
async function retryAsync(fn, { retries = 3, baseDelayMs = 3000, label = 'operation', onRetry = null } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn(attempt);
        } catch (err) {
            lastErr = err;
            if (attempt >= retries) break;
            const delay = baseDelayMs * Math.pow(2, attempt - 1);
            if (onRetry) onRetry(`${label} failed (attempt ${attempt}/${retries}): ${err.message}. Retrying in ${delay}ms...`);
            await sleep(delay);
        }
    }
    throw lastErr;
}

/**
 * Bounded, depth-limited, never-throws serializer. Route any object coming
 * from an untrusted/unbounded upstream payload through here instead of
 * calling JSON.stringify directly: a raw stringify on a sufficiently
 * large/pathological object can exhaust memory or throw a RangeError before
 * a surrounding try/catch runs cleanly. This never throws and never
 * produces more than a small, predictable number of bytes.
 */
function safeStringifyBounded(obj, maxBytes = 8192) {
    try {
        if (obj === null || obj === undefined) return JSON.stringify(obj);
        if (typeof obj !== 'object') {
            const s = JSON.stringify(obj);
            return s && s.length > maxBytes ? s.substring(0, maxBytes) + '...[TRUNCATED]"' : s;
        }
        const out = {};
        let used = 0;
        for (const key of Object.keys(obj)) {
            if (used >= maxBytes) { out.__truncated = true; break; }
            let val = obj[key];
            if (Array.isArray(val)) {
                if (val.length > 25) {
                    const originalLen = val.length;
                    val = val.slice(0, 25);
                    val.push(`...[${originalLen - 25} more items truncated]`);
                }
            } else if (typeof val === 'string' && val.length > 2000) {
                val = val.substring(0, 2000) + '...[TRUNCATED]';
            } else if (val && typeof val === 'object') {
                try {
                    const nested = {};
                    for (const nk of Object.keys(val).slice(0, 25)) {
                        const nv = val[nk];
                        if (nv === null || nv === undefined) nested[nk] = nv;
                        else if (Array.isArray(nv)) nested[nk] = `[array(${nv.length})]`;
                        else if (typeof nv === 'string' && nv.length > 500) nested[nk] = nv.substring(0, 500) + '...[TRUNCATED]';
                        else if (typeof nv === 'object') nested[nk] = '[nested object]';
                        else nested[nk] = nv;
                    }
                    val = nested;
                } catch (e) { val = '[unserializable nested object]'; }
            }
            let valStr;
            try { valStr = JSON.stringify(val); } catch (e) { valStr = '"[unserializable]"'; }
            out[key] = val;
            used += (valStr ? valStr.length : 0);
        }
        const result = JSON.stringify(out);
        return result.length > maxBytes * 2 ? result.substring(0, maxBytes * 2) + '...[TRUNCATED]"}' : result;
    } catch (err) {
        return JSON.stringify({ __serialization_error: true, reason: String((err && err.message) || err) });
    }
}

/** Total bytes of a directory tree. Entries that vanish mid-scan (a
 *  concurrent write or cull) are skipped rather than throwing. */
async function dirTotalBytes(dir) {
    let total = 0;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return 0; }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        try {
            total += entry.isDirectory() ? await dirTotalBytes(full) : (await fs.stat(full)).size;
        } catch (e) { /* vanished mid-scan — not fatal */ }
    }
    return total;
}

/** Streaming SHA256 of a file. */
function fileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fsSync.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

/**
 * Downloads a URL to a `.part` temp file, verifies it against Content-Length
 * (when provided) and/or an expected SHA256, and only THEN atomically
 * renames it into place. A process death, network drop or server-side
 * truncation mid-download can never leave a file at `destPath` that a later
 * boot mistakes for "complete". `onProgress` receives
 * (downloadedBytes, totalBytes). Returns { bytes, sha256 }.
 */
async function downloadAtomic(url, destPath, { headers = {}, onProgress = null, expectedSha256 = null, timeoutMs = null } = {}) {
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    const partPath = destPath + '.part';

    const doFetch = async () => {
        const res = await fetch(url, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
        const totalHeader = res.headers.get('content-length');
        const totalBytes = totalHeader ? parseInt(totalHeader, 10) : 0;
        let downloadedBytes = 0;
        const hash = crypto.createHash('sha256');
        const tee = new PassThrough();
        tee.on('data', (chunk) => {
            hash.update(chunk);
            downloadedBytes += chunk.length;
            if (onProgress) { try { onProgress(downloadedBytes, totalBytes); } catch (e) { /* never let UI code break a download */ } }
        });
        await pipeline(Readable.fromWeb(res.body), tee, fsSync.createWriteStream(partPath));

        if (totalBytes > 0 && downloadedBytes !== totalBytes) {
            throw new Error(`Download size mismatch for ${url}: expected ${totalBytes} bytes, got ${downloadedBytes}. Likely truncated connection.`);
        }
        const sha256 = hash.digest('hex');
        if (expectedSha256 && sha256 !== expectedSha256) {
            throw new Error(`SHA256 mismatch for ${url}: expected ${expectedSha256}, got ${sha256}.`);
        }
        return { bytes: downloadedBytes, sha256 };
    };

    try {
        const result = timeoutMs ? await withTimeout(doFetch(), timeoutMs, `download ${url}`) : await doFetch();
        await fs.rename(partPath, destPath);
        return result;
    } catch (err) {
        await fs.unlink(partPath).catch(() => {});
        throw err;
    }
}

/**
 * Streams a (optionally gzipped) JSON file through JSONStream at `jsonPath`,
 * calling `onItem(item, stream)` per match. Replaces five hand-rolled
 * copies of the same stream-to-Promise bridge.
 *
 * CRITICAL — this is the central enforcement of the "nothing throws out of
 * a stream callback" rule. A record-level throw escaping a JSONStream
 * 'data' handler silently kills the stream's internal read loop WITHOUT
 * ever firing 'error' or 'end', leaving the enclosing Promise pending
 * forever. That is a real, documented hang this project has already hit
 * once. Every call site gets the protection for free by using this.
 *
 * `tolerant: true` resolves with partial counts on a parser/decompression
 * error (right for scanning a possibly-truncated local archive); the
 * default rejects (right for ingesting a payload we just verified).
 * Resolves { scanned, errors, truncated }.
 */
function streamJsonPath(filePath, jsonPath, onItem, { gunzip = false, tolerant = false, onRecordError = null } = {}) {
    return new Promise((resolve, reject) => {
        const settle = settleOnce(resolve, reject);
        const counts = { scanned: 0, errors: 0, truncated: false, error: null };
        const finishPartial = (err) => {
            counts.truncated = true;
            counts.error = (err && err.message) || String(err || 'stream did not end cleanly');
            settle.resolve(counts);
        };

        let source;
        try { source = fsSync.createReadStream(filePath); } catch (e) { return settle.reject(e); }
        const parser = JSONStream.parse(jsonPath);

        parser.on('data', (item) => {
            try {
                counts.scanned++;
                onItem(item, source, counts);
            } catch (err) {
                counts.errors++;
                if (onRecordError) onRecordError(err, item);
            }
        });
        parser.on('end', () => settle.resolve(counts));
        parser.on('error', (err) => (tolerant ? finishPartial(err) : settle.reject(err)));
        source.on('error', (err) => (tolerant ? finishPartial(err) : settle.reject(err)));

        if (gunzip) {
            const gz = zlib.createGunzip();
            gz.on('error', (err) => {
                const wrapped = new Error(`Decompression failed for ${path.basename(filePath)} (archive may be truncated): ${err.message}`);
                return tolerant ? finishPartial(wrapped) : settle.reject(wrapped);
            });
            source.pipe(gz).pipe(parser);
        } else {
            source.pipe(parser);
        }
    });
}

/**
 * Streams gzipped newline-delimited JSON (.jsonl.gz), calling
 * `onObject(obj, rl)` per line. Same no-throw-escapes guarantee as
 * streamJsonPath. A malformed line is counted and skipped; a callback that
 * throws is counted separately, so one bad record can never abort the file.
 * Truncated gzip resolves with `truncated: true` rather than hanging.
 * Resolves { processed, malformed, callbackErrors, truncated }.
 */
function streamJsonlGz(gzPath, onObject, { onRecordError = null } = {}) {
    return new Promise((resolve, reject) => {
        const settle = settleOnce(resolve, reject);
        const counts = { processed: 0, malformed: 0, callbackErrors: 0, truncated: false };

        let rl;
        try {
            const fileStream = fsSync.createReadStream(gzPath);
            const gunzip = zlib.createGunzip();
            fileStream.on('error', settle.reject);
            gunzip.on('error', () => { counts.truncated = true; settle.resolve(counts); });
            rl = readline.createInterface({ input: fileStream.pipe(gunzip), crlfDelay: Infinity });
        } catch (e) { return settle.reject(e); }

        rl.on('line', (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let obj;
            try { obj = JSON.parse(trimmed); } catch (e) { counts.malformed++; return; }
            try {
                onObject(obj, rl);
                counts.processed++;
            } catch (err) {
                counts.callbackErrors++;
                if (onRecordError) onRecordError(err, obj);
            }
        });
        rl.on('close', () => settle.resolve(counts));
        rl.on('error', settle.reject);
    });
}

// ============================================================================
// SECTION 1C: STATEFUL PRIMITIVES (classes)
// ============================================================================
// House rule (b): a class appears here ONLY because a single function
// genuinely cannot do the job — the work needs several functions that share
// mutable state or call each other. Each class below replaced a cluster of
// module-level `let`s plus loose functions operating on them. None of them
// knows anything about MTG; all of them lift out into another project.
//
// If you are about to add a class here, check it isn't really just two
// independent functions sitting near each other (house rule c).
// ----------------------------------------------------------------------------

/**
 * A minimal FIFO async mutex.
 *
 * RISK-VS-COMPLEXITY NOTE (why a single global lock instead of true
 * concurrency): better-sqlite3 holds one synchronous connection, so any two
 * `.run()`/`.transaction()` calls from this process are already physically
 * serialized at the SQLite level and can never corrupt a table mid-write.
 * The actual danger is at a HIGHER level: our own snapshot/rollback
 * workflow. If pipeline A takes a hot snapshot, starts writing, and
 * pipeline B takes its OWN snapshot while A is mid-flight, B's snapshot now
 * contains A's uncommitted-in-spirit progress; if A later fails and rolls
 * back to A's snapshot, the entire database file is overwritten wholesale —
 * silently destroying every row B wrote after A's snapshot point, even
 * though B itself succeeded. That is a real, silent data-loss bug, not a
 * theoretical one, and it gets worse (not better) the more pipelines run
 * concurrently. Building a truly concurrent design would mean either
 * per-pipeline databases with an application-level merge step, or
 * row/table-scoped locking with careful dependency ordering — both
 * meaningfully more complex, and both still need *some* serialization
 * around the merge step, so the worst-case latency doesn't actually
 * improve much for a single-writer workload like this one. Given that
 * every guarded pipeline here is I/O-bound (network download, disk
 * streaming) far more than CPU-bound, and downloads happen fully OUTSIDE
 * the lock (see withSnapshotGuard call sites), the practical cost of full
 * serialization is small, while the correctness win is total. HTTP reads
 * (search, card lookups, image serving) never touch this lock at all —
 * only the four heavy background pipelines (MTGJSON, ManaPool, Scryfall
 * bulk/rulings, self-heal/rehydration) queue behind one another.
 *
 * `onChange` is optional so the class stays portable: this project uses it
 * to mirror queue depth into the TUI, another project can ignore it.
 */
class AsyncMutex {
    constructor(onChange = null) {
        this._queue = Promise.resolve();
        this._depth = 0;
        this.onChange = onChange;
    }
    /** Waiters currently queued behind the holder. */
    get queueDepth() { return Math.max(0, this._depth - 1); }
    _changed() { if (this.onChange) { try { this.onChange(this.queueDepth); } catch (e) { /* observer must never break the lock */ } } }
    acquire() {
        let releaseFn;
        const nextTurn = new Promise((resolve) => { releaseFn = resolve; });
        const waitFor = this._queue;
        this._depth++;
        this._changed();
        this._queue = this._queue.then(() => nextTurn);
        return waitFor.then(() => {
            let released = false;
            return () => {
                if (released) return;
                released = true;
                this._depth = Math.max(0, this._depth - 1);
                this._changed();
                releaseFn();
            };
        });
    }
}

/**
 * Concurrency + minimum-interval limiter with optional priority lanes.
 *
 * Replaces two near-identical hand-rolled limiters (outbound Scryfall API
 * calls; outbound image-CDN fetches) that between them owned six
 * module-level `let`s. Lanes are drained strictly in the order given, so
 * `lanes: ['urgent', 'background']` means a queued background item only
 * gets a slot once no urgent item is waiting — that is the mechanism
 * behind "a live request is never delayed by opportunistic preloading".
 * With one lane it is a plain rate limiter.
 *
 * Usage: `const release = await limiter.acquire('urgent'); try { ... } finally { release(); }`
 */
class RateLimiter {
    constructor({ maxConcurrent = 1, minIntervalMs = 0, lanes = ['default'] } = {}) {
        this.maxConcurrent = maxConcurrent;
        this.minIntervalMs = minIntervalMs;
        this.lanes = lanes;
        this.queues = new Map(lanes.map((lane) => [lane, []]));
        this.active = 0;
        this.lastStartedAt = 0;
    }
    acquire(lane = this.lanes[0]) {
        return new Promise((resolve) => {
            const attempt = async () => {
                const wait = Math.max(0, this.minIntervalMs - (Date.now() - this.lastStartedAt));
                if (wait > 0) await sleep(wait);
                if (this.active < this.maxConcurrent) {
                    this.active++;
                    this.lastStartedAt = Date.now();
                    resolve(() => this._release());
                } else {
                    (this.queues.get(lane) || this.queues.get(this.lanes[0])).push(attempt);
                }
            };
            attempt();
        });
    }
    _release() {
        this.active = Math.max(0, this.active - 1);
        for (const lane of this.lanes) {
            const queue = this.queues.get(lane);
            if (queue && queue.length > 0) { queue.shift()(); return; }
        }
    }
}

/**
 * Accumulates rows and writes them to SQLite in transactions of `size`.
 *
 * Replaces nine copies of the same eight-line dance (`let batch = []` +
 * a db.transaction closure + a length check at the push site + a final
 * leftover flush). A class rather than a function because push/flush share
 * the pending array, the prepared statement, the transaction and the
 * running totals — exactly house rule (b).
 *
 *  - `filter` runs INSIDE the transaction, preserving the semantics of the
 *    rehydration patchers (which check "does this row already exist?" at
 *    flush time, not push time).
 *  - `push(row, stream)` passing a stream routes the flush through
 *    pauseFlushResume so a big ingest stays cooperative.
 *  - `written` counts rows SQLite actually changed, so an
 *    `ON CONFLICT DO NOTHING` insert reports genuinely-new rows — which is
 *    what the ManaPool ledger needs to stay append-only and truthful.
 *  - `skipRowErrors` decides what a single bad row does. FALSE (default)
 *    lets it throw, aborting the transaction so the enclosing
 *    withSnapshotGuard rolls the whole ingest back — correct when we just
 *    verified the payload and a failure means something is genuinely wrong.
 *    TRUE counts and skips it — correct when opportunistically salvaging
 *    rows from a possibly-damaged local archive, where losing one record is
 *    much better than losing the whole recovery pass. Both behaviours
 *    existed before; neither is a default that suits every caller.
 *  - `params` maps a queued item to the object actually bound to the
 *    statement, so a caller can queue a richer item than the row itself.
 *    Needed because better-sqlite3 rejects an object carrying keys that
 *    don't match a named parameter — you cannot just staple extra fields
 *    onto the row and hope.
 *  - `onRowWritten` runs INSIDE the transaction immediately after a row is
 *    written, which is how dependent child rows (a card's tags) get
 *    committed atomically with their parent instead of in a second pass
 *    that a crash could leave half-done.
 */
class BatchWriter {
    constructor(dbHandle, sql, { size = 1000, filter = null, params = null, onRowWritten = null, onFlush = null, skipRowErrors = false } = {}) {
        this.stmt = dbHandle.prepare(sql);
        this.size = size;
        this.filter = filter;
        this.params = params;
        this.onRowWritten = onRowWritten;
        this.onFlush = onFlush;
        this.skipRowErrors = skipRowErrors;
        this.rows = [];
        this.written = 0;
        this.skipped = 0;
        this.errors = 0;
        this.tx = dbHandle.transaction((pending) => {
            const accepted = [];
            let skipped = 0;
            for (const item of pending) {
                try {
                    if (this.filter && !this.filter(item)) { skipped++; continue; }
                    if (this.stmt.run(this.params ? this.params(item) : item).changes > 0) {
                        accepted.push(item);
                        if (this.onRowWritten) this.onRowWritten(item);
                    } else {
                        skipped++;
                    }
                } catch (err) {
                    if (!this.skipRowErrors) throw err;
                    this.errors++;
                }
            }
            return { accepted, skipped };
        });
    }
    get pending() { return this.rows.length; }
    /** Queues a row; flushes automatically once `size` is reached. */
    push(row, stream = null) {
        this.rows.push(row);
        if (this.rows.length < this.size) return null;
        return this.flush(stream);
    }
    /** Writes whatever is queued. Returns { accepted, skipped } or null. */
    flush(stream = null) {
        if (this.rows.length === 0) return null;
        const pending = this.rows;
        this.rows = [];
        let result = null;
        const run = () => {
            result = this.tx(pending);
            this.written += result.accepted.length;
            this.skipped += result.skipped;
        };
        if (stream) pauseFlushResume(stream, run); else run();
        if (result && this.onFlush) this.onFlush(result);
        return result;
    }
}

/**
 * Tracks in-flight transfers so a UI can render live progress bars.
 *
 * Replaces six copies of "set a map entry, build an identical onProgress
 * closure that recomputes percent/detail, delete the entry in a finally".
 * `run()` is the whole pattern in one call and cannot leak an entry even
 * if the transfer throws.
 *
 * `liveRedraw` exists to preserve an existing behavioural difference
 * exactly: image fetches redrew the UI on every chunk, bulk downloads
 * relied on the 1s repaint timer. Bulk downloads must NOT redraw per chunk
 * — the repaint reads os.cpus()/v8 heap stats and doing that per 64KB of a
 * multi-GB file is real overhead, not a cosmetic choice.
 */
class TransferMonitor {
    constructor(onChange = null) {
        this.active = new Map();
        this.onChange = onChange;
    }
    get size() { return this.active.size; }
    entries() { return this.active.entries(); }
    has(key) { return this.active.has(key); }
    _changed() { if (this.onChange) { try { this.onChange(); } catch (e) { /* UI must never break a transfer */ } } }
    /** Registers a transfer and returns its onProgress(downloaded, total) callback. */
    begin(key, name, { liveRedraw = false } = {}) {
        this.active.set(key, { name, percent: 0, bytes: 0, totalBytes: 0, detail: 'Connecting...' });
        this._changed();
        return (downloaded, total) => {
            const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
            const detail = total > 0 ? `${formatBytes(downloaded)} / ${formatBytes(total)}` : formatBytes(downloaded);
            this.active.set(key, { name, percent, bytes: downloaded, totalBytes: total, detail });
            if (liveRedraw) this._changed();
        };
    }
    end(key) { if (this.active.delete(key)) this._changed(); }
    /** begin -> fn(onProgress) -> end, with end guaranteed. */
    async run(key, name, fn, opts = {}) {
        const onProgress = this.begin(key, name, opts);
        try { return await fn(onProgress); } finally { this.end(key); }
    }
}

/**
 * Append-only JSONL file with serialized writes.
 *
 * A class because append() and restore() share the path AND because
 * appends must chain: concurrent batch flushes can legitimately overlap
 * around a pauseFlushResume boundary, and two un-serialized
 * fs.appendFile calls can interleave and corrupt a line. The chain lives
 * with the file it protects instead of as a stray module-level Promise.
 */
class JsonlLedger {
    constructor(filePath) {
        this.path = filePath;
        this.chain = Promise.resolve();
    }
    exists() { return fsSync.existsSync(this.path); }
    /**
     * Appends rows. Fire-and-forget from the caller's perspective (never
     * await it inline with a DB transaction — a slow disk would stall
     * ingestion), but internally serialized so appends can't interleave.
     */
    append(rows, onError = null) {
        if (!rows || rows.length === 0) return this.chain;
        const lines = rows.map((r) => { try { return JSON.stringify(r); } catch (e) { return null; } }).filter(Boolean).join('\n') + '\n';
        this.chain = this.chain
            .then(() => fs.appendFile(this.path, lines))
            .catch((e) => { if (onError) onError(e, rows.length); });
        return this.chain;
    }
    /**
     * Replays every line through `onRow`. Never rejects — resolves with
     * { lines, malformed } so a partially-corrupt ledger still yields
     * everything that was readable.
     */
    replay(onRow) {
        return new Promise((resolve) => {
            if (!this.exists()) { resolve({ lines: 0, malformed: 0 }); return; }
            let lines = 0;
            let malformed = 0;
            const rl = readline.createInterface({ input: fsSync.createReadStream(this.path), crlfDelay: Infinity });
            rl.on('line', (line) => {
                const trimmed = line.trim();
                if (!trimmed) return;
                try { onRow(JSON.parse(trimmed)); lines++; } catch (e) { malformed++; }
            });
            rl.on('close', () => resolve({ lines, malformed }));
            rl.on('error', () => resolve({ lines, malformed }));
        });
    }
}

/**
 * Bounded in-memory ring of log entries with monotonically increasing ids,
 * so a polling client can ask for "everything after id N" race-free.
 * A class because push/since/the sequence counter/the buffer are one unit.
 */
class LogRing {
    constructor(max = 2000) {
        this.max = max;
        this.entries = [];
        this.seq = 0;
    }
    push(entry) {
        this.seq++;
        this.entries.push({ id: this.seq, ts: Date.now(), ...entry });
        if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    }
    /** Entries newer than `id`, or everything buffered when `id` is null. */
    since(id) {
        return (id === null || id === undefined || Number.isNaN(id))
            ? this.entries
            : this.entries.filter((e) => e.id > id);
    }
}

// ============================================================================
// SECTION 2: GLOBAL STATE & METRICS
// ============================================================================
const stats = {
    dbStatus: 'Initializing',
    cardCount: 0,
    salesCount: 0,
    cachedImages: 0,
    uncachedImages: 0,
    cacheHits: 0,
    cacheMisses: 0,
    mtgjsonState: 'Idle',
    manapoolState: 'Waiting',
    scryfallState: 'Idle',
    rulingsState: 'Idle',
    tagsState: 'Idle',
    enrichmentState: 'Idle',
    dbSize: '0 MB',
    totalRequests: 0,
    rps: 0,
    peakRps: 0,
    status2xx: 0,
    status4xx: 0,
    status5xx: 0,
    lastAuditStatus: 'Pending',
    lastAuditAt: null,
    lastMtgjsonSyncAt: null,
    lastManapoolSyncAt: null,
    lastScryfallSyncAt: null,
    rollbacksPerformed: 0,
    snapshotsTaken: 0,
    healActionsTaken: 0,
    patchedFromBackup: 0,
    cardsMissingScryfallData: 0,
    cardsEnrichedThisSession: 0,
    manapoolFileEntries: 0,
    manapoolImportedEntries: 0,
    manapoolIntegrityStatus: 'Unknown',
    dbLockQueueDepth: 0,
    dbLockActive: 'None',
    restartNotice: null,
    diskCacheBytesUsed: 0,
    diskCacheBudgetBytes: DISK_BUDGET_CACHE_BYTES,
    diskArchiveBytesUsed: 0,
    diskArchiveBudgetBytes: DISK_BUDGET_ARCHIVE_BYTES,
    diskAuditStatus: 'Pending',
    lastDiskAuditAt: null,
    imagesCulledForSpace: 0,
    archiveItemsCulledForSpace: 0,
    bytesFreedForSpace: 0,
};

let reqsThisSecond = 0;
const fileHistory = [];
const requestRing = [];
let db = null;
let dbGeneration = 0;
let shuttingDown = false;

// Manual-trigger flags, set by the TUI keybinds and the admin API and
// consumed by the relevant background worker on its next tick. Objects
// rather than bare booleans so a closure can mutate them by reference.
const manapoolForceFlag = { force: false };
const enrichmentForceFlag = { force: false };

// ----------------------------------------------------------------------------
// The one place every Section 1C primitive is instantiated and wired to this
// project. Everything above this line is generic; everything below it is the
// daemon. If you need a limiter/batcher/ledger, take it from here rather than
// building another one (ponytail rung 2).
// ----------------------------------------------------------------------------
const dbWriteLock = new AsyncMutex((depth) => { stats.dbLockQueueDepth = depth; });
const transfers = new TransferMonitor(() => updateUI());
const logRing = new LogRing(LOG_BUFFER_MAX);
const manapoolLedger = new JsonlLedger(MANAPOOL_LEDGER_PATH);

// Outbound politeness limits. Scryfall's single-card API and its image CDN
// are rate-limited independently, so they get one limiter each.
const scryfallApiLimiter = new RateLimiter({
    maxConcurrent: SCRYFALL_API_MAX_CONCURRENT,
    minIntervalMs: SCRYFALL_API_MIN_INTERVAL_MS,
});
// Two lanes: an opportunistic background preload only gets a slot once no
// on-demand request is waiting, so live traffic is never queued behind it.
const imageLimiter = new RateLimiter({
    maxConcurrent: IMG_MAX_CONCURRENT_FETCHES,
    minIntervalMs: IMG_MIN_INTERVAL_MS,
    lanes: ['urgent', 'background'],
});

// ============================================================================
// SECTION 3: BLESSED TUI
// ============================================================================
const screen = blessed.screen({ smartCSR: true, title: 'MTG Oracle Daemon v4.0 (Bedrock)' });

const leftColWidth = '38%';
const rightColWidth = '62%';

// Six panels previously repeated the same border/tags/scrollbar/style block
// verbatim. One factory, six call sites that now say only what differs.
const PANEL_BASE = { border: { type: 'line' }, tags: true };
const PANEL_SCROLL = { scrollable: true, scrollbar: { ch: ' ', inverse: true } };
function panel(kind, { color = 'cyan', textColor = 'white', scroll = false, ...opts }) {
    return blessed[kind]({
        ...PANEL_BASE,
        ...(scroll ? PANEL_SCROLL : {}),
        ...opts,
        style: { border: { fg: color }, text: { fg: textColor } },
    });
}

const statsBox = panel('box', {
    top: 0, left: 0, width: leftColWidth, height: '54%',
    label: ' SYSTEM STATS & METRICS ', scroll: true,
});
const historyBox = panel('box', {
    top: '54%', left: 0, width: leftColWidth, height: '14%',
    label: ' FILE HISTORY ',
});
const downloadsBox = panel('box', {
    top: '68%', left: 0, width: leftColWidth, height: '18%',
    label: ' ACTIVE DOWNLOADS ', scroll: true,
});
const trafficBox = panel('log', {
    top: '86%', left: 0, width: leftColWidth, height: '14%',
    label: ' INCOMING TRAFFIC (live) ', scroll: true, color: 'magenta',
});
const logBox = panel('log', {
    top: 0, left: leftColWidth, width: rightColWidth, height: '92%',
    label: ' VERBOSE LIVE EVENT LOG (FULL TRACE) ', scroll: true,
});
const footerBox = panel('box', {
    top: '92%', left: leftColWidth, width: rightColWidth, height: '8%',
    color: 'grey', textColor: 'grey',
    content: ' {bold}[q/C-c]{/bold} quit  {bold}[s]{/bold} Scryfall resync  {bold}[r]{/bold} MTGJSON resync  {bold}[m]{/bold} ManaPool resync  {bold}[h]{/bold} self-heal  {bold}[e]{/bold} enrich now  {bold}[b]{/bold} restore snapshot  {bold}[d]{/bold} disk audit',
});

for (const box of [statsBox, historyBox, downloadsBox, trafficBox, logBox, footerBox]) screen.append(box);

// Keybinds as data: every one was "log a line, then kick off an action, then
// swallow the rejection into a tagged log". Declared once, applied in a loop.
const TUI_ACTIONS = [
    {
        keys: ['escape', 'q', 'C-c'], errTag: 'SYSTEM',
        announce: 'Shutdown key pressed. Terminating gracefully...',
        run: () => gracefulShutdown('user-quit', true),
    },
    {
        keys: ['s', 'S'], errTag: 'SCRYFALL_ERR',
        announce: 'Manual Scryfall bulk resync triggered from TUI.',
        run: () => runScryfallBulkSync(true),
    },
    {
        keys: ['r', 'R'], errTag: 'MTGJSON_ERR',
        announce: 'Manual MTGJSON resync triggered from TUI.',
        run: () => checkMtgJsonSync(true),
    },
    {
        keys: ['m', 'M'], errTag: 'MANAPOOL_ERR',
        announce: 'Manual ManaPool resync triggered from TUI.',
        run: () => { manapoolForceFlag.force = true; },
    },
    {
        keys: ['h', 'H'], errTag: 'AUDIT_ERR',
        announce: 'Manual self-heal triggered from TUI.',
        run: () => runSelfAudit(),
    },
    {
        keys: ['e', 'E'], errTag: 'ENRICH_ERR',
        announce: 'Manual enrichment sweep triggered from TUI.',
        run: () => { enrichmentForceFlag.force = true; },
    },
    {
        keys: ['b', 'B'], errTag: 'RESTORE_ERR',
        announce: 'Manual snapshot restore triggered from TUI.',
        run: () => restoreFromBestAvailableSnapshot('manual-tui-request')
            .then((restored) => { if (restored) initDatabase(); else vLog('RESTORE_ERR', 'No usable snapshot was available.'); }),
    },
    {
        keys: ['d', 'D'], errTag: 'DISK_AUDIT_ERR',
        announce: 'Manual disk space audit triggered from TUI.',
        run: () => runDiskSpaceAudit(),
    },
];

for (const { keys, announce, run, errTag } of TUI_ACTIONS) {
    screen.key(keys, () => {
        vLog('SYSTEM', announce);
        try {
            const result = run();
            if (result && typeof result.catch === 'function') result.catch((e) => vLog(errTag, e.message));
        } catch (e) {
            vLog(errTag, e.message);
        }
    });
}

function addHistory(name, detail) {
    fileHistory.unshift({ name, detail, time: new Date().toLocaleTimeString() });
    if (fileHistory.length > MAX_HISTORY) fileHistory.pop();
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function updateUI() {
    const barLen = 12;
    const spinner = SPINNER_FRAMES[Math.floor(Date.now() / 200) % SPINNER_FRAMES.length];

    let historyHtml = fileHistory.length === 0 ? ' {grey-fg}No completed files{/grey-fg}\n' : '';
    for (const item of fileHistory) {
        historyHtml += ` {green-fg}✔{/green-fg} ${item.name} {grey-fg}(${item.detail}) [${item.time}]{/grey-fg}\n`;
    }

    let downloadsHtml = transfers.size === 0 ? ' {grey-fg}No active downloads{/grey-fg}\n' : '';
    for (const [, dl] of transfers.entries()) {
        if (dl.totalBytes > 0) {
            const filled = Math.max(0, Math.min(barLen, Math.round((dl.percent / 100) * barLen)));
            downloadsHtml += ` {bold}${dl.name}{/bold}\n [${'█'.repeat(filled)}${'-'.repeat(barLen - filled)}] ${dl.percent}% (${dl.detail})\n`;
        } else {
            downloadsHtml += ` {bold}${dl.name}{/bold}\n {yellow-fg}${spinner}{/yellow-fg} STREAM (${dl.detail})\n`;
        }
    }

    const uptimeSec = Math.floor(process.uptime());
    const uptimeStr = `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`;

    const mem = process.memoryUsage();
    const maxHeapMB = (v8.getHeapStatistics().heap_size_limit / 1024 / 1024).toFixed(0);
    const heapStr = `${(mem.heapUsed / 1024 / 1024).toFixed(1)} / ${maxHeapMB} MB`;
    const rssStr = `${(mem.rss / 1024 / 1024).toFixed(1)} MB`;
    const cpuLoad = os.loadavg().map((n) => n.toFixed(2)).join(' / ');
    const sysMemStr = `${((os.totalmem() - os.freemem()) / 1024 / 1024 / 1024).toFixed(1)} / ${(os.totalmem() / 1024 / 1024 / 1024).toFixed(1)} GB`;
    const cpuCount = os.cpus().length;

    const asTime = (ts) => (ts ? new Date(ts).toLocaleTimeString() : 'never');
    const asDateTime = (ts) => (ts ? new Date(ts).toLocaleString() : 'never');

    statsBox.setContent(
        ` {bold}SYSTEM & RUNTIME{/bold}\n` +
        ` Uptime:        {yellow-fg}${uptimeStr}{/yellow-fg}   Supervised: {yellow-fg}${typeof process.send === 'function' ? 'yes' : 'no'}{/yellow-fg}\n` +
        ` CPU Load(1/5/15m): {yellow-fg}${cpuLoad}{/yellow-fg} (${cpuCount} cores)\n` +
        ` Sys RAM Used:  {yellow-fg}${sysMemStr}{/yellow-fg}\n` +
        ` Node Heap:     {yellow-fg}${heapStr}{/yellow-fg}   RSS: {yellow-fg}${rssStr}{/yellow-fg}\n` +
        ` {bold}DATABASE & CACHE{/bold}\n` +
        ` DB Status:     {green-fg}${stats.dbStatus}{/green-fg}   Size: {yellow-fg}${stats.dbSize}{/yellow-fg}\n` +
        ` DB Lock:       {cyan-fg}${stats.dbLockActive}{/cyan-fg}  Queue depth: {yellow-fg}${stats.dbLockQueueDepth}{/yellow-fg}\n` +
        ` Total Cards:   {cyan-fg}${stats.cardCount.toLocaleString()}{/cyan-fg}\n` +
        ` Sales Logged:  {magenta-fg}${stats.salesCount.toLocaleString()}{/magenta-fg}\n` +
        ` Img Cached:    {cyan-fg}${stats.cachedImages.toLocaleString()}{/cyan-fg}  Uncached: {red-fg}${stats.uncachedImages.toLocaleString()}{/red-fg}\n` +
        ` Img Hit/Miss:  {green-fg}${stats.cacheHits}{/green-fg} / {red-fg}${stats.cacheMisses}{/red-fg}\n` +
        ` Scry Missing:  {red-fg}${stats.cardsMissingScryfallData.toLocaleString()}{/red-fg}  Enriched(session): {green-fg}${stats.cardsEnrichedThisSession.toLocaleString()}{/green-fg}\n` +
        ` MP File Rows:  {cyan-fg}${stats.manapoolFileEntries.toLocaleString()}{/cyan-fg}  Imported: {cyan-fg}${stats.manapoolImportedEntries.toLocaleString()}{/cyan-fg}  {yellow-fg}${stats.manapoolIntegrityStatus}{/yellow-fg}\n` +
        ` Self-Audit:    {green-fg}${stats.lastAuditStatus}{/green-fg} {grey-fg}(${asTime(stats.lastAuditAt)}){/grey-fg}\n` +
        ` Snapshots:     {cyan-fg}${stats.snapshotsTaken}{/cyan-fg}  Rollbacks: {red-fg}${stats.rollbacksPerformed}{/red-fg}  Heals: {yellow-fg}${stats.healActionsTaken}{/yellow-fg}\n` +
        ` Backup-Patched:{cyan-fg}${stats.patchedFromBackup}{/cyan-fg}\n` +
        ` Disk (cache):  {cyan-fg}${formatBytes(stats.diskCacheBytesUsed)}{/cyan-fg} / {yellow-fg}${formatBytes(stats.diskCacheBudgetBytes)}{/yellow-fg}\n` +
        ` Disk (archive):{cyan-fg}${formatBytes(stats.diskArchiveBytesUsed)}{/cyan-fg} / {yellow-fg}${formatBytes(stats.diskArchiveBudgetBytes)}{/yellow-fg}  {grey-fg}(${stats.diskAuditStatus}){/grey-fg}\n` +
        ` {bold}SOURCES{/bold}\n` +
        ` MTGJSON:       {yellow-fg}${stats.mtgjsonState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastMtgjsonSyncAt)}){/grey-fg}\n` +
        ` ManaPool:      {yellow-fg}${stats.manapoolState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastManapoolSyncAt)}){/grey-fg}\n` +
        ` Scryfall:      {yellow-fg}${stats.scryfallState}{/yellow-fg} {grey-fg}(${asDateTime(stats.lastScryfallSyncAt)}){/grey-fg}\n` +
        ` Rulings:       {yellow-fg}${stats.rulingsState}{/yellow-fg}\n` +
        ` Tagger Tags:   {yellow-fg}${stats.tagsState}{/yellow-fg}\n` +
        ` Enrichment:    {yellow-fg}${stats.enrichmentState}{/yellow-fg}\n` +
        ` {bold}HTTP TRAFFIC{/bold}\n` +
        ` RPS (peak):    {green-fg}${stats.rps}{/green-fg} ({magenta-fg}${stats.peakRps}{/magenta-fg})  Total: ${stats.totalRequests.toLocaleString()}\n` +
        ` 2xx/4xx/5xx:   {green-fg}${stats.status2xx}{/green-fg} / {yellow-fg}${stats.status4xx}{/yellow-fg} / {red-fg}${stats.status5xx}{/red-fg}\n` +
        ` Active DLs:    {cyan-fg}${transfers.size}{/cyan-fg}` +
        (stats.restartNotice ? `\n {bold}{red-fg}${stats.restartNotice}{/red-fg}{/bold}` : '')
    );

    historyBox.setContent(historyHtml);
    downloadsBox.setContent(downloadsHtml);
    screen.render();
}

// Tag -> colour buckets, in priority order (first match wins). Previously an
// if/else-if chain inside vLog; as data it stays readable as it grows, and
// the SAME bucket feeds both the blessed TUI and the web log view so the two
// can never drift apart.
const LOG_TAG_COLORS = [
    { color: 'red-fg', match: (t) => t.includes('ERR') || t.includes('CRITICAL') || t.includes('FAIL') },
    { color: 'yellow-fg', match: (t) => ['DL', 'SNAPSHOT', 'RESTORE', 'MIGRATE', 'HEAL', 'PARSE', 'STREAM'].some((k) => t.includes(k)) },
    { color: 'green-fg', match: (t) => t.includes('SUCCESS') || t === 'DB' || t === 'SYSTEM' || t === 'AUDIT' },
    { color: 'magenta-fg', match: (t) => t.startsWith('STAGE') || ['QUERY', 'CACHE', 'INSPECT'].includes(t) },
];
function logTagColor(tag) {
    const hit = LOG_TAG_COLORS.find((bucket) => bucket.match(tag));
    return hit ? hit.color : 'cyan-fg';
}

function vLog(tag, msg) {
    const time = new Date().toISOString().replace('T', ' ').substring(11, 19);
    const tagColor = logTagColor(tag);

    try {
        logBox.log(`{grey-fg}[${time}]{/grey-fg} {bold}{${tagColor}}[${tag}]{/${tagColor}}{/bold} ${msg}`);
        screen.render();
    } catch (e) { /* TUI must never crash the process */ }

    if (process.env.MTG_HEADLESS === '1' || !process.stdout.isTTY) {
        console.log(`[${time}] [${tag}] ${msg}`);
    }
    // The web log view is best-effort and is never the reason vLog throws.
    try { logRing.push({ tag, msg: String(msg), color: tagColor }); } catch (e) { /* noop */ }
}

function tLog(method, urlPath, status, durationMs) {
    const color = status >= 500 ? 'red-fg' : status >= 400 ? 'yellow-fg' : 'green-fg';
    try {
        trafficBox.log(`{${color}}${method}{/${color}} ${urlPath} {grey-fg}[${status} | ${durationMs}ms]{/grey-fg}`);
        screen.render();
    } catch (e) { /* ignore TUI errors */ }
}

setInterval(updateUI, 1000);

// Heartbeat to the supervisor: as long as this fires, the event loop is
// alive and not deadlocked. If it stops, the supervisor's watchdog notices
// within its timeout and force-restarts the whole worker.
setInterval(() => sendToSupervisor({ type: 'heartbeat', ts: Date.now() }), HEARTBEAT_INTERVAL_MS);

// ============================================================================
// SECTION 4: AUDIT LOG (persisted, DB-backed)
// ============================================================================
// Two independent one-job functions. They do NOT become a class: neither
// calls the other and neither holds state, so a wrapper would add a layer
// and buy nothing (house rule c). Left exactly as they are on purpose.
function auditLog(level, tag, message) {
    vLog(tag, message);
    if (!db) return;
    try {
        db.prepare('INSERT INTO audit_log (ts, level, tag, message) VALUES (?, ?, ?, ?)')
            .run(Date.now(), level, tag, String(message).substring(0, 4000));
    } catch (e) {
        vLog('AUDIT_LOG_ERR', `Failed to persist audit row: ${e.message}`);
    }
}

function trimAuditLog() {
    if (!db) return;
    try {
        const count = db.prepare('SELECT COUNT(*) AS cnt FROM audit_log').get().cnt;
        if (count <= AUDIT_LOG_RETENTION_ROWS) return;
        const excess = count - AUDIT_LOG_RETENTION_ROWS;
        db.prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY id ASC LIMIT ?)').run(excess);
        vLog('AUDIT', `Trimmed ${excess} old audit_log rows (retention cap ${AUDIT_LOG_RETENTION_ROWS}).`);
    } catch (e) {
        vLog('AUDIT_ERR', `Failed to trim audit_log: ${e.message}`);
    }
}

// ============================================================================
// SECTION 5: DIRECTORY BOOTSTRAP
// ============================================================================
const REQUIRED_DIRS = [
    CACHE_DIR, IMG_CACHE_DIR, TMP_DIR,
    BACKUP_DIR, BACKUP_MTGJSON_DIR, BACKUP_MANAPOOL_DIR, BACKUP_SCRYFALL_DIR, BACKUP_SNAPSHOT_DIR,
    PUBLIC_DIR,
];

async function ensureDirectories() {
    vLog('BOOT', 'Verifying directory structures across cache, backup, and public assets...');
    for (const dir of REQUIRED_DIRS) {
        try {
            await fs.mkdir(dir, { recursive: true });
            vLog('BOOT', `Directory verified: ${path.relative(ROOT_DIR, dir)}`);
        } catch (err) {
            // A single unwritable directory should not prevent boot entirely —
            // log loudly and let downstream code fail (and self-heal / retry)
            // at the point it actually needs that specific directory.
            vLog('BOOT_ERR', `Could not create/verify directory ${dir}: ${err.message}`);
        }
    }
}

// ============================================================================
// SECTION 6: DATABASE — SCHEMA, MIGRATIONS, FTS5, SNAPSHOTS, CASCADING RESTORE
// ============================================================================
const CARD_TABLE_COLUMNS = {
    scryfall_id: 'TEXT PRIMARY KEY',
    mtgjson_uuid: 'TEXT',
    oracle_id: 'TEXT',
    illustration_id: 'TEXT',
    name: 'TEXT',
    lang: 'TEXT',
    set_code: 'TEXT',
    set_name: 'TEXT',
    set_type: 'TEXT',
    collector_number: 'TEXT',
    rarity: 'TEXT',
    type_line: 'TEXT',
    mana_cost: 'TEXT',
    cmc: 'REAL',
    colors: 'TEXT',
    color_identity: 'TEXT',
    color_mask: 'INTEGER',
    identity_mask: 'INTEGER',
    produced_mana: 'TEXT',
    produced_mana_mask: 'INTEGER',
    color_indicator: 'TEXT',
    color_indicator_mask: 'INTEGER',
    keywords: 'TEXT',
    power: 'TEXT',
    power_num: 'REAL',
    toughness: 'TEXT',
    toughness_num: 'REAL',
    loyalty: 'TEXT',
    loyalty_num: 'REAL',
    layout: 'TEXT',
    artist: 'TEXT',
    oracle_text: 'TEXT',
    flavor_text: 'TEXT',
    legalities: 'TEXT',
    games: 'TEXT',
    reserved: 'INTEGER',
    foil: 'INTEGER',
    nonfoil: 'INTEGER',
    full_art: 'INTEGER',
    textless: 'INTEGER',
    promo: 'INTEGER',
    variation: 'INTEGER',
    border_color: 'TEXT',
    frame: 'TEXT',
    released_at: 'TEXT',
    edhrec_rank: 'INTEGER',
    penny_rank: 'INTEGER',
    watermark: 'TEXT',
    price_usd: 'REAL',
    price_usd_foil: 'REAL',
    price_eur: 'REAL',
    mtgjson_data: 'TEXT',
    scryfall_data: 'TEXT',
    updated_at: 'INTEGER',
    source_sync_id: 'TEXT',
    scryfall_synced_at: 'INTEGER',
};

function buildCreateCardsTableSQL() {
    const cols = Object.entries(CARD_TABLE_COLUMNS).map(([name, type]) => `${name} ${type}`).join(',\n                ');
    return `CREATE TABLE IF NOT EXISTS cards (\n                ${cols}\n            );`;
}

/**
 * Mana-cost SYMBOL-MULTISET matching for m:/mana: search, registered as a
 * SQLite scalar function (SQL has no practical way to compare multisets
 * held in a string on its own).
 *
 * A CLASS, not three loose functions (house rule b / user's rule): the
 * match cannot be done by one function — it needs parsing AND counting AND
 * comparison — and an instance genuinely owns the parsed result, so the
 * card's cost is parsed once per comparison rather than re-scanned by each
 * helper in turn. Handles both curly-brace ("{2}{U}{U}") and shorthand
 * ("2uu") input on the query side; stored card mana_cost is always
 * curly-brace form from Scryfall. `:`/`>=` means "contains at least these
 * symbols" (extras on the card are fine); `=` means an exact
 * symbol-for-symbol match. Replaces an earlier plain case-insensitive
 * string-equality check that only worked if the user happened to type the
 * cost in exactly the stored format and order.
 */
class ManaCost {
    constructor(input) {
        this.symbols = ManaCost.parse(input);
        this.counts = new Map();
        for (const s of this.symbols) this.counts.set(s, (this.counts.get(s) || 0) + 1);
    }
    static parse(str) {
        if (!str) return [];
        const curly = String(str).match(/\{[^}]+\}/g);
        if (curly) return curly.map((s) => s.slice(1, -1).toUpperCase());
        const symbols = [];
        for (const ch of String(str)) {
            if (/[0-9]/.test(ch)) symbols.push(ch);
            else if (/[wubrgcxs]/i.test(ch)) symbols.push(ch.toUpperCase());
        }
        return symbols;
    }
    get size() { return this.counts.size; }
    countOf(symbol) { return this.counts.get(symbol) || 0; }
    /** True when this cost satisfies `query` under `op` ('=' exact, else superset). */
    satisfies(query, op) {
        if (query.size === 0) return false;
        if (op === '=') {
            if (this.size !== query.size) return false;
            for (const [sym, n] of query.counts) if (this.countOf(sym) !== n) return false;
            return true;
        }
        for (const [sym, n] of query.counts) if (this.countOf(sym) < n) return false;
        return true;
    }
    /** SQL-facing entry point: returns 1/0 and never throws. */
    static matches(cardManaCost, queryValue, op) {
        try {
            return new ManaCost(cardManaCost).satisfies(new ManaCost(queryValue), op) ? 1 : 0;
        } catch (e) { return 0; }
    }
}

function registerManaMatchFunction(dbHandle) {
    try {
        dbHandle.function('MANA_MATCH', { deterministic: true }, (cardCost, queryVal, op) => ManaCost.matches(cardCost, queryVal, op));
    } catch (e) {
        vLog('DB_ERR', `Failed to register MANA_MATCH SQL function: ${e.message}`);
    }
}

/** Removes SQLite's WAL/SHM sidecars for the main DB file. */
function removeDbSidecars() {
    for (const suffix of ['-wal', '-shm']) {
        const p = DB_PATH + suffix;
        if (fsSync.existsSync(p)) { try { fsSync.unlinkSync(p); } catch (e) { /* noop */ } }
    }
}

// Every table's full column set, so ANY older database — including one
// predating a table entirely — is brought fully up to date on boot rather
// than only the four tables that happened to have had a migration written
// for them. SCHEMA_SQL creates whatever is missing wholesale (CREATE TABLE
// IF NOT EXISTS); this map then fills in per-column gaps in tables that
// already exist but are a version behind. `cards` reuses CARD_TABLE_COLUMNS
// so the schema and the migration can never disagree about it.
const MIGRATION_COLUMNS = {
    cards: CARD_TABLE_COLUMNS,
    card_tags: { scryfall_id: 'TEXT', tag: 'TEXT', source: "TEXT DEFAULT 'metadata'" },
    oracle_tags: { tag_id: 'TEXT', slug: 'TEXT', label: 'TEXT', oracle_id: 'TEXT' },
    illustration_tags: { tag_id: 'TEXT', slug: 'TEXT', label: 'TEXT', illustration_id: 'TEXT' },
    rulings: { id: 'TEXT', oracle_id: 'TEXT', scryfall_id: 'TEXT', published_at: 'TEXT', source: 'TEXT', comment: 'TEXT' },
    manapool_sales: {
        id: 'TEXT', scryfall_id: 'TEXT', date: 'INTEGER', price: 'REAL', condition: 'TEXT',
        foil: 'INTEGER', language: 'TEXT', quantity: 'INTEGER', raw_data: 'TEXT',
        source_date: 'TEXT', ingested_at: 'INTEGER',
    },
    image_cache: {
        scryfall_id: 'TEXT', type: 'TEXT', face: "TEXT NOT NULL DEFAULT 'front'", rel_path: 'TEXT',
        bytes: 'INTEGER', sha256: 'TEXT', cached_at: 'INTEGER',
        hit_count: 'INTEGER NOT NULL DEFAULT 0', last_hit_at: 'INTEGER',
    },
    sync_state: { key: 'TEXT', value: 'TEXT', updated_at: 'INTEGER' },
    import_audit: {
        date: 'TEXT', source: 'TEXT', file_entry_count: 'INTEGER', imported_count: 'INTEGER',
        skipped_count: 'INTEGER', expected_row_total: 'INTEGER', status: 'TEXT', checked_at: 'INTEGER',
    },
    audit_log: { ts: 'INTEGER', level: 'TEXT', tag: 'TEXT', message: 'TEXT' },
};

/**
 * Forward-only column migration: adds any column a prior schema version is
 * missing, never drops anything. Four hand-written copies of this loop
 * collapsed into one function driven by MIGRATION_COLUMNS. No-op once
 * caught up, and safe on a table that doesn't exist yet.
 *
 * SQLite cannot ALTER a column into a PRIMARY KEY or add a UNIQUE column,
 * so a PK that genuinely changed shape needs a table rebuild — see
 * runStructuralMigrations(). Anything a plain ADD COLUMN can express is
 * handled here. `INTEGER PRIMARY KEY AUTOINCREMENT` columns are skipped
 * because they only exist at CREATE time (audit_log.id is why).
 */
function ensureColumns(table, columns) {
    let existing;
    try { existing = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name); }
    catch (e) { return 0; }
    if (existing.length === 0) return 0;

    let added = 0;
    for (const [col, type] of Object.entries(columns)) {
        if (existing.includes(col)) continue;
        // ADD COLUMN can't express a PRIMARY KEY; strip it and let the
        // rebuild path own any real key change.
        const addType = type.replace(' PRIMARY KEY', '');
        vLog('DB_MIGRATE', `Adding missing column ${table}.${col} (${addType})...`);
        try {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${addType}`);
            added++;
        } catch (e) {
            vLog('DB_MIGRATE_ERR', `Could not add column ${table}.${col}: ${e.message}`);
        }
    }
    return added;
}

/** Brings every table in MIGRATION_COLUMNS up to the current column set. */
function migrateAllTables() {
    let added = 0;
    for (const [table, columns] of Object.entries(MIGRATION_COLUMNS)) added += ensureColumns(table, columns);
    if (added > 0) auditLog('INFO', 'DB_MIGRATE', `Schema migration added ${added} missing column(s) to an older database.`);
    return added;
}

const SCHEMA_SQL = `
    ${buildCreateCardsTableSQL()}
    CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_cards_set ON cards(set_code);
    CREATE INDEX IF NOT EXISTS idx_cards_uuid ON cards(mtgjson_uuid);
    CREATE INDEX IF NOT EXISTS idx_cards_oracle_id ON cards(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_cards_rarity ON cards(rarity);
    CREATE INDEX IF NOT EXISTS idx_cards_cmc ON cards(cmc);
    CREATE INDEX IF NOT EXISTS idx_cards_released ON cards(released_at);
    CREATE INDEX IF NOT EXISTS idx_cards_missing_scry ON cards(scryfall_synced_at);

    CREATE TABLE IF NOT EXISTS card_tags (
        scryfall_id     TEXT,
        tag             TEXT,
        source          TEXT DEFAULT 'metadata',
        PRIMARY KEY (scryfall_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_card_tags_tag ON card_tags(tag);

    -- REAL Scryfall Tagger data (confirmed available as official bulk-data
    -- types 'oracle_tags' and 'art_tags' — see Section 12). Kept as their own
    -- tables joined by oracle_id/illustration_id at query time instead of
    -- exploding into card_tags per-printing, since one oracle tag can apply to
    -- thousands of printings and denormalizing would multiply the bulk file's
    -- row count by the average printings-per-card for no real benefit.
    CREATE TABLE IF NOT EXISTS oracle_tags (
        tag_id          TEXT,
        slug            TEXT,
        label           TEXT,
        oracle_id       TEXT,
        PRIMARY KEY (tag_id, oracle_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oracle_tags_oracle ON oracle_tags(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_oracle_tags_slug ON oracle_tags(slug);

    CREATE TABLE IF NOT EXISTS illustration_tags (
        tag_id          TEXT,
        slug            TEXT,
        label           TEXT,
        illustration_id TEXT,
        PRIMARY KEY (tag_id, illustration_id)
    );
    CREATE INDEX IF NOT EXISTS idx_illustration_tags_illus ON illustration_tags(illustration_id);
    CREATE INDEX IF NOT EXISTS idx_illustration_tags_slug ON illustration_tags(slug);

    CREATE TABLE IF NOT EXISTS rulings (
        id              TEXT PRIMARY KEY,
        oracle_id       TEXT,
        scryfall_id     TEXT,
        published_at    TEXT,
        source          TEXT,
        comment         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rulings_oracle ON rulings(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_rulings_scryfall ON rulings(scryfall_id);

    CREATE TABLE IF NOT EXISTS manapool_sales (
        id              TEXT PRIMARY KEY,
        scryfall_id     TEXT,
        date            INTEGER,
        price           REAL,
        condition       TEXT,
        foil            INTEGER,
        language        TEXT,
        quantity        INTEGER,
        raw_data        TEXT,
        source_date     TEXT,
        ingested_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_sales_scryfall ON manapool_sales(scryfall_id);
    CREATE INDEX IF NOT EXISTS idx_sales_date ON manapool_sales(date);
    CREATE INDEX IF NOT EXISTS idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date);

    CREATE TABLE IF NOT EXISTS image_cache (
        scryfall_id     TEXT NOT NULL,
        type            TEXT NOT NULL,
        face            TEXT NOT NULL DEFAULT 'front',
        rel_path        TEXT,
        bytes           INTEGER,
        sha256          TEXT,
        cached_at       INTEGER,
        hit_count       INTEGER NOT NULL DEFAULT 0,
        last_hit_at     INTEGER,
        PRIMARY KEY (scryfall_id, type, face)
    );

    CREATE TABLE IF NOT EXISTS sync_state (
        key             TEXT PRIMARY KEY,
        value           TEXT,
        updated_at      INTEGER
    );

    CREATE TABLE IF NOT EXISTS import_audit (
        date            TEXT NOT NULL,
        source          TEXT NOT NULL,
        file_entry_count INTEGER,
        imported_count  INTEGER,
        skipped_count   INTEGER,
        expected_row_total INTEGER,
        status          TEXT,
        checked_at      INTEGER,
        PRIMARY KEY (date, source)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        ts              INTEGER,
        level           TEXT,
        tag             TEXT,
        message         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
`;

// FTS5 full-text index over the fields Scryfall search treats as "text"
// targets. External-content table keyed off cards' implicit rowid, kept in
// sync via triggers so every INSERT/UPDATE/UPSERT/DELETE on `cards`
// automatically maintains the index — nothing in the ingestion pipelines
// needs to know FTS5 exists.
const FTS_TRIGGERS_SQL = `
    CREATE TRIGGER IF NOT EXISTS cards_fts_ai AFTER INSERT ON cards BEGIN
        INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
        VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text);
    END;
    CREATE TRIGGER IF NOT EXISTS cards_fts_ad AFTER DELETE ON cards BEGIN
        INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text)
        VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text);
    END;
    CREATE TRIGGER IF NOT EXISTS cards_fts_au AFTER UPDATE ON cards BEGIN
        INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text)
        VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text);
        INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
        VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text);
    END;
`;

const DB_PRAGMAS = [
    'journal_mode = WAL',
    'synchronous = NORMAL',
    'busy_timeout = 15000',
    'cache_size = -262144',
    'temp_store = MEMORY',
    'foreign_keys = OFF',
];

/** PRAGMA integrity_check(1) on any open handle. */
function integrityOf(handle) {
    const result = handle.prepare('PRAGMA integrity_check(1)').get();
    return { ok: !!result && Object.values(result)[0] === 'ok', result };
}

/**
 * One-off migrations that a plain column-add can't express. Kept separate
 * from ensureColumns because each is genuinely bespoke — do not try to
 * "generalise" these; the whole point is that they encode specific history.
 */
function runStructuralMigrations() {
    // BUGFIX (found via live testing): an earlier version's unique index on
    // manapool_sales(scryfall_id, date, price, condition, foil, quantity,
    // language) silently collapsed genuinely-distinct sales that happened to
    // share every one of those tracked values (e.g. two separate line items in
    // the same batch of recent_sales with identical timestamp/price/quantity)
    // — this was misread as "finding dupes on a fresh run" and was actually
    // real data loss. Conflict resolution now happens on the primary key `id`
    // alone (see Section 11's occurrence-disambiguated hashing), so this old
    // index must be dropped on any database that still has it.
    try {
        const oldIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_sales_unique'").get();
        if (oldIdx) {
            vLog('DB_MIGRATE', 'Dropping obsolete idx_sales_unique (superseded by id-based conflict resolution — see changelog).');
            db.exec('DROP INDEX idx_sales_unique');
        }
    } catch (e) { vLog('DB_MIGRATE_ERR', `Could not drop legacy idx_sales_unique: ${e.message}`); }

    // image_cache's PRIMARY KEY grew a `face` column (front/back) to support
    // double-faced card images — SQLite can't ALTER a PRIMARY KEY in place, so
    // an existing table without `face` gets rebuilt: old rows are assumed to be
    // the front face (the only kind ever cached before this change).
    try {
        const imgCols = db.prepare('PRAGMA table_info(image_cache)').all().map((c) => c.name);
        if (imgCols.length > 0 && !imgCols.includes('face')) {
            vLog('DB_MIGRATE', 'Rebuilding image_cache to add `face` to its primary key (double-faced card support)...');
            db.exec(`
                ALTER TABLE image_cache RENAME TO image_cache_old_migrating;
                CREATE TABLE image_cache (
                    scryfall_id     TEXT NOT NULL,
                    type            TEXT NOT NULL,
                    face            TEXT NOT NULL DEFAULT 'front',
                    rel_path        TEXT,
                    bytes           INTEGER,
                    sha256          TEXT,
                    cached_at       INTEGER,
                    PRIMARY KEY (scryfall_id, type, face)
                );
                INSERT INTO image_cache (scryfall_id, type, face, rel_path, bytes, sha256, cached_at)
                    SELECT scryfall_id, type, 'front', rel_path, bytes, sha256, cached_at FROM image_cache_old_migrating;
                DROP TABLE image_cache_old_migrating;
            `);
        }
    } catch (e) { vLog('DB_MIGRATE_ERR', `Could not migrate image_cache to include face: ${e.message}`); }

    // Usage-weighted eviction index (see Section 8B). The hit_count/
    // last_hit_at columns themselves are plain adds and are handled by
    // migrateAllTables(), which runs straight after this.
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_image_cache_hits ON image_cache(hit_count, last_hit_at)'); }
    catch (e) { vLog('DB_MIGRATE_ERR', `Could not create idx_image_cache_hits: ${e.message}`); }
}

/** Creates the FTS5 virtual table, backfilling it once if `cards` is already populated. */
function ensureFtsIndex() {
    db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
            name, type_line, oracle_text, flavor_text,
            content='cards', content_rowid='rowid'
        );
    `);
    const ftsCount = db.prepare('SELECT COUNT(*) AS cnt FROM cards_fts').get().cnt;
    const cardsCount = db.prepare('SELECT COUNT(*) AS cnt FROM cards').get().cnt;
    if (ftsCount === 0 && cardsCount > 0) {
        vLog('DB_MIGRATE', `Populating FTS5 index for ${cardsCount} existing card(s) (one-time backfill)...`);
        db.exec(`INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
                 SELECT rowid, name, type_line, oracle_text, flavor_text FROM cards`);
    }
    db.exec(FTS_TRIGGERS_SQL);
}

function initDatabase(attempt = 0) {
    if (attempt > 4) {
        // We have tried opening fresh, restoring snapshots, and wiping —
        // repeatedly failing past this point means something outside our
        // control (disk full, filesystem read-only, permissions). Log as
        // loudly as possible and let the supervisor's heartbeat watchdog
        // eventually notice the worker never reaches 'ready' and recycle it,
        // rather than spinning forever in a tight synchronous retry loop.
        stats.dbStatus = 'FATAL — see logs';
        auditLog('CRITICAL', 'DB_FATAL', 'Exhausted all database recovery attempts (fresh open, snapshot restore, wipe). Check disk space and filesystem permissions.');
        return;
    }

    try {
        vLog('DB', `Opening SQLite database connection at ${DB_PATH} (attempt ${attempt + 1})...`);
        db = new Database(DB_PATH);
        dbGeneration++;

        const integrity = integrityOf(db);
        if (!integrity.ok) throw new Error(`Database failed integrity_check on open: ${JSON.stringify(integrity.result)}`);

        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        registerManaMatchFunction(db);

        vLog('DB', 'Executing table creation schemas if not present...');
        db.exec(SCHEMA_SQL);

        // Forward-migration, in this order and for a reason:
        //   1. Structural rebuilds first — a changed PRIMARY KEY needs the
        //      old table renamed/copied/dropped, and that must happen before
        //      anything tries to ADD COLUMN onto the table being replaced.
        //   2. Then every table's columns, so ANY older database (including
        //      the pre-Bedrock "Monolith" schema) is brought fully current
        //      without ever dropping data.
        //   3. Then the FTS index, which reads the columns steps 1-2 ensure.
        // All three are no-ops once caught up, so this is safe on every boot.
        runStructuralMigrations();
        migrateAllTables();
        ensureFtsIndex();

        stats.dbStatus = 'ONLINE (WAL)';
        vLog('DB', 'Database initialized successfully.');
        updateCounts();
    } catch (err) {
        vLog('DB_ERR', `Database error during init: ${err.message}`);
        stats.dbStatus = 'RECOVERING';
        updateUI();
        try { if (db) db.close(); } catch (e) { /* noop */ }
        db = null;

        // Recovery order matters: ALWAYS prefer restoring a known-good
        // snapshot over wiping to empty, since a snapshot might be only
        // minutes old and preserve nearly everything, whereas wiping
        // discards data that a full re-sync may take hours to rebuild.
        restoreFromBestAvailableSnapshot('db-open-or-integrity-failure')
            .then((restored) => {
                if (restored) {
                    vLog('DB_RESTORE_SUCCESS', 'Recovered database from a prior snapshot after open/integrity failure.');
                } else {
                    vLog('DB_RESTORE', 'No usable snapshot was available. Wiping to a fresh empty database — self-heal will rehydrate from local backup archives on boot.');
                    if (fsSync.existsSync(DB_PATH)) {
                        const corruptPath = `${DB_PATH}.corrupt.${Date.now()}`;
                        try { fsSync.renameSync(DB_PATH, corruptPath); vLog('DB_RESTORE', `Corrupt database preserved for forensics at ${corruptPath}`); }
                        catch (e) { try { fsSync.unlinkSync(DB_PATH); } catch (e2) { /* noop */ } }
                    }
                    removeDbSidecars();
                }
                initDatabase(attempt + 1);
            })
            .catch((restoreErr) => {
                vLog('DB_RESTORE_ERR', `Snapshot restore attempt itself failed: ${restoreErr.message}. Falling back to fresh database.`);
                initDatabase(attempt + 1);
            });
    }
}

/** Total on-disk bytes of the live database, including its WAL/SHM sidecars. */
function dbFileBytes() {
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
        const p = DB_PATH + suffix;
        if (fsSync.existsSync(p)) total += fsSync.statSync(p).size;
    }
    return total;
}

function updateCounts() {
    if (!db) return;
    try {
        const countOf = (sql) => db.prepare(sql).get().cnt;
        stats.cardCount = countOf('SELECT COUNT(*) AS cnt FROM cards');
        stats.salesCount = countOf('SELECT COUNT(*) AS cnt FROM manapool_sales');
        stats.cachedImages = countOf('SELECT COUNT(*) AS cnt FROM image_cache');
        stats.uncachedImages = Math.max(0, stats.cardCount - stats.cachedImages);
        stats.cardsMissingScryfallData = countOf('SELECT COUNT(*) AS cnt FROM cards WHERE scryfall_synced_at IS NULL');
        stats.dbSize = formatBytes(dbFileBytes());
        updateUI();
    } catch (err) {
        vLog('DB_STATS_ERR', `Failed to update counts: ${err.message}`);
    }
}

// Two independent accessors, deliberately not a class (house rule c).
function getSyncState(key) {
    try {
        const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
        return row ? row.value : null;
    } catch (e) { return null; }
}

function setSyncState(key, value) {
    try {
        db.prepare(`
            INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(key, String(value), Date.now());
    } catch (e) {
        vLog('DB_ERR', `Failed to persist sync_state[${key}]: ${e.message}`);
    }
}

/**
 * STATS PERSISTENCE — addresses the documented "reboot forgets everything"
 * gap: sync timestamps and cumulative counters used to live purely in the
 * in-memory `stats` object and reset to zero on every restart even though
 * nothing about the underlying history actually changed. Two mechanisms:
 *   1. The three "last synced" timestamps were ALREADY being written to
 *      sync_state on every successful sync but never read back into `stats`
 *      at boot — loadStatsSnapshot() does it from those existing keys.
 *   2. Everything else (counters that increment continuously rather than
 *      once per sync) is persisted as one JSON blob under a single
 *      sync_state key, written periodically — not on every increment, which
 *      would mean a DB write per HTTP request — and once more on shutdown.
 * rps/peakRps/status2xx/4xx/5xx/requestRing are deliberately NOT persisted:
 * those describe live traffic right now, not history, and resetting them on
 * restart is correct, not a bug.
 */
const STATS_SNAPSHOT_KEY = 'stats_snapshot_v1';
const STATS_PERSIST_FIELDS = [
    'totalRequests', 'cacheHits', 'cacheMisses',
    'snapshotsTaken', 'rollbacksPerformed', 'healActionsTaken',
    'patchedFromBackup', 'cardsEnrichedThisSession',
    'lastAuditAt', 'lastAuditStatus',
];
// sync_state key -> stats field, for the timestamps already written by each pipeline.
const SYNC_TIMESTAMP_FIELDS = {
    mtgjson_last_sync: 'lastMtgjsonSyncAt',
    manapool_last_sync: 'lastManapoolSyncAt',
    scryfall_bulk_last_sync: 'lastScryfallSyncAt',
};

function persistStatsSnapshot() {
    if (!db) return;
    try {
        const snapshot = {};
        for (const key of STATS_PERSIST_FIELDS) snapshot[key] = stats[key];
        setSyncState(STATS_SNAPSHOT_KEY, JSON.stringify(snapshot));
    } catch (e) {
        vLog('STATS_PERSIST_ERR', `Failed to persist stats snapshot: ${e.message}`);
    }
}

function loadStatsSnapshot() {
    try {
        for (const [stateKey, statsField] of Object.entries(SYNC_TIMESTAMP_FIELDS)) {
            const value = getSyncState(stateKey);
            if (value) stats[statsField] = parseInt(value, 10);
        }

        const raw = getSyncState(STATS_SNAPSHOT_KEY);
        if (!raw) {
            vLog('BOOT', 'No persisted stats snapshot found (first run, or an older database predating this feature) — cumulative counters start fresh.');
            return;
        }
        const snapshot = JSON.parse(raw);
        for (const key of STATS_PERSIST_FIELDS) {
            if (snapshot[key] !== undefined && snapshot[key] !== null) stats[key] = snapshot[key];
        }
        vLog('BOOT', `Restored persisted stats from a previous run: ${stats.totalRequests.toLocaleString()} lifetime requests, ${stats.cacheHits.toLocaleString()} cache hits, last audit ${stats.lastAuditStatus || 'unknown'}.`);
    } catch (e) {
        vLog('STATS_PERSIST_ERR', `Failed to restore stats snapshot (starting fresh): ${e.message}`);
    }
}

// ============================================================================
// SECTION 7: SNAPSHOTS, MUTEX-GUARDED MUTATIONS, CASCADING RESTORE
// ============================================================================
async function snapshotDatabase(tag) {
    const backupPath = path.join(BACKUP_SNAPSHOT_DIR, `cards_${tag.replace(/[^a-z0-9_-]/gi, '_')}_${Date.now()}.db.bak`);
    vLog('SNAPSHOT', `Creating hot database snapshot [tag: ${tag}] -> ${path.relative(ROOT_DIR, backupPath)}`);
    try {
        await db.backup(backupPath);
        stats.snapshotsTaken++;
        vLog('SNAPSHOT_SUCCESS', `Database snapshot saved successfully (${formatBytes(fsSync.statSync(backupPath).size)}).`);
        pruneOldSnapshots().catch(() => {});
        return backupPath;
    } catch (err) {
        vLog('SNAPSHOT_ERR', `Backup snapshot failed: ${err.message}`);
        try { await fs.unlink(backupPath); } catch (e) { /* may not have been created */ }
        return null;
    }
}

/** Retained snapshot files, newest first. */
async function listSnapshots(excludePaths = []) {
    const found = [];
    try {
        for (const name of await fs.readdir(BACKUP_SNAPSHOT_DIR)) {
            if (!name.endsWith('.db.bak')) continue;
            const full = path.join(BACKUP_SNAPSHOT_DIR, name);
            if (excludePaths.includes(full)) continue;
            try { found.push({ path: full, mtimeMs: (await fs.stat(full)).mtimeMs }); }
            catch (e) { /* vanished mid-scan */ }
        }
    } catch (e) { return []; }
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function pruneOldSnapshots() {
    try {
        for (const { path: full } of (await listSnapshots()).slice(SNAPSHOT_RETENTION_COUNT)) {
            await fs.unlink(full).catch(() => {});
            vLog('SNAPSHOT_PRUNE', `Removed aged snapshot ${path.basename(full)}`);
        }
    } catch (e) {
        vLog('SNAPSHOT_PRUNE_ERR', e.message);
    }
}

/**
 * Copies one specific snapshot file over DB_PATH and verifies it with a
 * throwaway connection + integrity_check before trusting it. Throws if the
 * snapshot itself turns out to be unusable (never silently "succeeds" with
 * a bad file). Does NOT reconnect the global `db` handle or touch
 * `dbGeneration` — every caller is responsible for calling initDatabase()
 * afterward if/when it wants a live connection again. This keeps the
 * restore primitive simple and makes every call site's control flow
 * explicit rather than relying on hidden reconnection side effects.
 */
function restoreDatabaseFromExactSnapshot(snapshotPath) {
    if (db) { try { db.close(); } catch (e) { /* noop */ } db = null; }
    removeDbSidecars();
    fsSync.copyFileSync(snapshotPath, DB_PATH);

    let test = null;
    try {
        test = new Database(DB_PATH);
        const integrity = integrityOf(test);
        test.close();
        test = null;
        if (!integrity.ok) throw new Error(`Restored snapshot failed integrity_check: ${JSON.stringify(integrity.result)}`);
    } catch (err) {
        if (test) { try { test.close(); } catch (e) { /* noop */ } }
        throw err;
    }
    stats.rollbacksPerformed++;
}

/**
 * Cascades backwards through every retained snapshot, newest first, until
 * one actually restores cleanly (survives copy + integrity_check), or none
 * do. This is the direct answer to "roll back 5 times and even the
 * rollback didn't complete" — each failed candidate is logged and excluded,
 * and the next-oldest is tried automatically. Assumes the caller already
 * holds dbWriteLock (or that nothing else could possibly be contending for
 * it yet, e.g. very early boot) — see restoreFromBestAvailableSnapshot for
 * the lock-acquiring public entry point.
 */
async function restoreFromBestAvailableSnapshotLocked(reason, excludePaths = []) {
    const candidates = await listSnapshots(excludePaths);
    if (candidates.length === 0) {
        vLog('RESTORE', `[${reason}] No retained snapshots available to restore from.`);
        return false;
    }

    for (const { path: full } of candidates) {
        vLog('RESTORE', `[${reason}] Attempting restore from snapshot: ${path.basename(full)}`);
        try {
            restoreDatabaseFromExactSnapshot(full);
            auditLog('INFO', 'RESTORE_SUCCESS', `[${reason}] Successfully restored from snapshot ${path.basename(full)}.`);
            return true;
        } catch (err) {
            auditLog('ERROR', 'RESTORE_CANDIDATE_FAIL', `[${reason}] Snapshot ${path.basename(full)} was itself unusable (${err.message}) — trying next-oldest retained snapshot.`);
        }
    }
    auditLog('CRITICAL', 'RESTORE_EXHAUSTED', `[${reason}] Every retained snapshot (${candidates.length}) failed to restore.`);
    return false;
}

/** Public, lock-acquiring entry point for restoring outside of an
 *  already-guarded operation (boot-time recovery, manual TUI trigger). */
async function restoreFromBestAvailableSnapshot(reason) {
    const release = await dbWriteLock.acquire();
    stats.dbLockActive = `restore:${reason}`;
    try {
        return await restoreFromBestAvailableSnapshotLocked(reason);
    } finally {
        stats.dbLockActive = 'None';
        release();
    }
}

/**
 * The single choke point every bulk-mutation pipeline routes through:
 * acquire the global write lock (see AsyncMutex for why this is a single
 * lock rather than fine-grained concurrency) -> snapshot -> attempt,
 * bounded by a timeout -> on any failure, roll back to this operation's own
 * pre-mutation snapshot; if THAT specific rollback itself fails, cascade
 * through every older retained snapshot; if every single one fails, leave
 * the (possibly inconsistent) database in place rather than destroying it
 * further, and log CRITICAL so it surfaces everywhere (TUI, audit_log,
 * supervisor console).
 */
async function withSnapshotGuard(tag, fn, { timeoutMs = DEFAULT_OP_TIMEOUT_MS } = {}) {
    const release = await dbWriteLock.acquire();
    stats.dbLockActive = tag;
    try {
        const snapshotPath = await snapshotDatabase(tag);
        try {
            return await withTimeout(Promise.resolve().then(fn), timeoutMs, tag);
        } catch (err) {
            auditLog('ERROR', `${tag}_GUARD_FAIL`, `Guarded operation failed: ${err.message}. Rolling back.`);
            if (!snapshotPath) {
                vLog('GUARD_ERR', 'No snapshot was available to roll back to — leaving DB state as-is.');
                throw err;
            }
            try {
                restoreDatabaseFromExactSnapshot(snapshotPath);
                initDatabase();
                vLog('RESTORE_SUCCESS', `[${tag}] Rolled back to this operation's own pre-mutation snapshot. Daemon remains online.`);
            } catch (restoreErr) {
                auditLog('CRITICAL', `${tag}_RESTORE_FAIL`, `This operation's own snapshot failed to restore (${restoreErr.message}). Cascading through older retained snapshots...`);
                const cascaded = await restoreFromBestAvailableSnapshotLocked(`${tag}_cascade`, [snapshotPath]);
                if (cascaded) {
                    initDatabase();
                } else {
                    auditLog('CRITICAL', `${tag}_RESTORE_EXHAUSTED`, 'Every retained snapshot failed. Leaving current database in place. A fresh rehydration pass from local backup archives is recommended (will happen automatically on next restart if card count looks empty/low).');
                    if (!db) initDatabase();
                }
            }
            throw err;
        }
    } finally {
        stats.dbLockActive = 'None';
        release();
    }
}

// ============================================================================
// SECTION 8: SELF-AUDIT / SELF-HEAL
// ============================================================================
/** Lightweight, mutex-only (no full snapshot) guard for small, cheap,
 * idempotent single-row writes — see the AsyncMutex note for why heavy
 * pipelines get a full snapshot but single-row upserts do not: taking a
 * whole-database file copy on every image-cache row or per-card enrichment
 * write would be enormously wasteful of disk I/O for something that is
 * trivially safe to just retry if it's ever lost. The mutex acquisition
 * alone is still essential, though: without it, a single-row write could
 * land in the middle of a bulk pipeline's restoreDatabaseFromExactSnapshot
 * (which closes and overwrites the underlying file), throwing a confusing
 * low-level error or silently writing into a file that's about to vanish. */
async function withWriteLock(fn) {
    const release = await dbWriteLock.acquire();
    try { return await fn(); } finally { release(); }
}

const REQUIRED_TABLES = ['cards', 'card_tags', 'rulings', 'manapool_sales', 'image_cache', 'sync_state', 'import_audit', 'audit_log'];

// Referential-integrity sweeps. Five copies of "count matching rows, delete
// them, log, bump the counter" became this table plus one loop — adding a
// new sweep is now a single line rather than a new block.
const ORPHAN_PURGES = [
    {
        label: 'orphaned sales records',
        table: 'manapool_sales',
        where: 'NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = manapool_sales.scryfall_id)',
    },
    {
        label: 'orphaned card_tags rows',
        table: 'card_tags',
        where: 'NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = card_tags.scryfall_id)',
    },
    {
        label: 'orphaned rulings rows',
        table: 'rulings',
        where: 'scryfall_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = rulings.scryfall_id)',
    },
];

/** Deletes rows matching each sweep. Returns how many sweeps actually fired. */
function purgeOrphans() {
    let actions = 0;
    for (const { label, table, where } of ORPHAN_PURGES) {
        const count = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${where}`).get().cnt;
        if (count === 0) continue;
        db.prepare(`DELETE FROM ${table} WHERE ${where}`).run();
        vLog('HEAL', `Purged ${count} ${label}.`);
        actions++;
    }
    return actions;
}

/** Drops cards whose primary key isn't a well-formed Scryfall UUID. */
function purgeMalformedCards() {
    const bad = db.prepare('SELECT scryfall_id FROM cards').all()
        .filter((r) => !r.scryfall_id || !UUID_RE.test(r.scryfall_id));
    if (bad.length === 0) return 0;
    vLog('HEAL', `Found ${bad.length} cards with malformed scryfall_id. Purging...`);
    const del = db.prepare('DELETE FROM cards WHERE scryfall_id = ?');
    db.transaction((rows) => { for (const r of rows) del.run(r.scryfall_id); })(bad);
    return 1;
}

/** Drops image_cache rows whose backing file is missing, empty or unreadable. */
function reconcileImageCacheRows() {
    const rows = db.prepare('SELECT scryfall_id, type, face, rel_path FROM image_cache').all();
    const del = db.prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?');
    let stale = 0;
    db.transaction((list) => {
        for (const row of list) {
            try {
                const full = path.join(IMG_CACHE_DIR, row.rel_path || '');
                if (row.rel_path && fsSync.existsSync(full) && fsSync.statSync(full).size > 0) continue;
            } catch (e) { /* treat an unreadable path as stale, same as missing */ }
            del.run(row.scryfall_id, row.type, row.face);
            stale++;
        }
    })(rows);
    if (stale === 0) return 0;
    vLog('HEAL', `Reconciled ${stale} stale image_cache rows.`);
    return 1;
}

let isHealing = false;
async function runSelfAudit() {
    if (isHealing) { vLog('AUDIT', 'Self-audit already in progress; skipping overlapping run.'); return; }
    isHealing = true;
    vLog('AUDIT', 'Running scheduled database integrity and schema audit...');
    try {
        if (!db) { vLog('AUDIT', 'No live database handle right now — skipping this audit cycle.'); return; }

        let integrity;
        try { integrity = integrityOf(db); } catch (e) { integrity = { ok: false, result: null }; }
        if (!integrity.ok) {
            auditLog('CRITICAL', 'AUDIT_INTEGRITY_FAIL', `Live database failed integrity_check: ${integrity.result ? JSON.stringify(integrity.result) : '(query threw)'}. Attempting cascading snapshot restore.`);
            const restored = await restoreFromBestAvailableSnapshot('scheduled-audit-integrity-fail');
            if (restored) initDatabase(); else vLog('AUDIT_ERR', 'No usable snapshot available; will retry next audit cycle.');
            return;
        }

        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
        const missingTables = REQUIRED_TABLES.filter((t) => !tables.includes(t));
        if (missingTables.length > 0) {
            auditLog('CRITICAL', 'AUDIT_SCHEMA_FAIL', `Critical table(s) missing: ${missingTables.join(', ')}. Repairing schema.`);
            initDatabase();
            return;
        }

        let healActions = 0;
        try {
            healActions += await withSnapshotGuard('self_heal_purge', async () =>
                purgeOrphans() + purgeMalformedCards() + reconcileImageCacheRows());
        } catch (purgeErr) {
            vLog('AUDIT_ERR', `Purge sub-pass failed and was rolled back by its own guard: ${purgeErr.message}`);
        }

        try {
            const mpAudit = await auditManapoolCompleteness();
            if (mpAudit && mpAudit.triggeredReimport) healActions++;
        } catch (e) {
            vLog('AUDIT_ERR', `ManaPool completeness audit failed: ${e.message}`);
        }

        updateCounts();
        if (stats.cardsMissingScryfallData > 0) {
            vLog('AUDIT', `${stats.cardsMissingScryfallData.toLocaleString()} card(s) still missing cross-referenced Scryfall data — background enrichment trickle is closing this gap.`);
        }

        try { db.pragma('wal_checkpoint(PASSIVE)'); } catch (e) { vLog('AUDIT_ERR', `WAL checkpoint failed: ${e.message}`); }
        trimAuditLog();

        stats.healActionsTaken += healActions;
        stats.lastAuditStatus = healActions > 0 ? `Healed (${healActions} action(s))` : 'Healthy (OK)';
        stats.lastAuditAt = Date.now();
        auditLog('INFO', 'AUDIT_SUCCESS', `Self-audit complete. ${healActions} heal action(s) taken.`);
    } catch (err) {
        auditLog('ERROR', 'AUDIT_ERR', `Audit anomaly: ${err.message}`);
        stats.lastAuditStatus = 'Anomaly detected — attempting repair';
        try {
            vLog('HEAL', 'Attempting emergency REINDEX + VACUUM...');
            db.exec('REINDEX;');
            db.exec('VACUUM;');
            stats.lastAuditStatus = 'Repaired via VACUUM/REINDEX';
            vLog('HEAL_SUCCESS', 'Database vacuumed, reindexed, and optimized.');
        } catch (healErr) {
            vLog('HEAL_ERR', `Emergency self-healing failed: ${healErr.message}. Attempting cascading snapshot restore.`);
            try {
                const restored = await restoreFromBestAvailableSnapshot('audit-emergency-fallback');
                if (restored) { initDatabase(); } else { await rehydrateFromBackups(); }
            } catch (rehydrateErr) {
                vLog('HEAL_ERR', `Backup rehydration also failed: ${rehydrateErr.message}`);
            }
        }
        stats.lastAuditAt = Date.now();
    } finally {
        isHealing = false;
        updateCounts();
    }
}

// ============================================================================
// SECTION 8B: DISK SPACE BUDGET AUDIT
// ============================================================================
// Keeps the daemon's total on-disk footprint under DISK_BUDGET_TOTAL_BYTES,
// split into two independently-tracked pools:
//   - "cache": the image cache (IMG_CACHE_DIR). Culled by USAGE, not just
//     age — least-hit images go first, so a popular card's art survives
//     even if it's old, while a one-off preload nobody ever actually
//     looked at gets reclaimed first regardless of how recently it landed.
//   - "archive": MTGJSON/ManaPool/Scryfall raw backup archives + DB
//     snapshots, combined into one pool and culled strictly oldest-first,
//     since there's no "usage" concept for a backup file.
// Neither pool ever goes below what's needed to keep the daemon
// self-healing: the single newest DB snapshot and the single
// most-recently-dated archive folder per source are never culled, no
// matter how far over budget the rest of the pool is — losing the very
// last restore point or the very last local rehydration source in the
// name of hitting a byte target would defeat the whole point of having them.

/** Bytes to reclaim to get back under budget (with hysteresis), or 0 if within it. */
function bytesOverBudget(usedBytes, budgetBytes) {
    if (usedBytes <= budgetBytes) return 0;
    return usedBytes - Math.floor(budgetBytes * DISK_AUDIT_TARGET_FRACTION);
}

/**
 * Culls least-used, then least-recently-used, cached images until the
 * image cache pool is back under budget. Usage comes straight from
 * image_cache.hit_count/last_hit_at (see recordImageHit) — a row that's
 * never been hit (hit_count = 0, last_hit_at NULL) sorts first no matter
 * how new it is, ahead of even a very old but frequently-viewed image.
 */
async function auditImageCacheBudget() {
    const nothing = { culled: 0, freedBytes: 0 };
    if (!db) return nothing;

    let totalBytes = 0;
    try { totalBytes = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM image_cache').get().total; }
    catch (e) { vLog('DISK_AUDIT_ERR', `Could not compute image cache size: ${e.message}`); return nothing; }

    stats.diskCacheBytesUsed = totalBytes;
    const toFree = bytesOverBudget(totalBytes, DISK_BUDGET_CACHE_BYTES);
    if (toFree === 0) return nothing;

    vLog('DISK_AUDIT', `Image cache (${formatBytes(totalBytes)}) is over budget (${formatBytes(DISK_BUDGET_CACHE_BYTES)}). Culling least-used images to free ~${formatBytes(toFree)}...`);

    let candidates = [];
    try {
        candidates = db.prepare(`
            SELECT scryfall_id, type, face, rel_path, bytes, hit_count, last_hit_at, cached_at
            FROM image_cache
            ORDER BY hit_count ASC, COALESCE(last_hit_at, cached_at, 0) ASC, cached_at ASC
        `).all();
    } catch (e) {
        vLog('DISK_AUDIT_ERR', `Could not enumerate image cache candidates: ${e.message}`);
        return nothing;
    }

    let culled = 0;
    let freed = 0;
    await withWriteLock(async () => {
        const del = db.prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?');
        for (const row of candidates) {
            if (freed >= toFree) break;
            try {
                if (row.rel_path) {
                    try { fsSync.unlinkSync(path.join(IMG_CACHE_DIR, row.rel_path)); }
                    catch (e) { /* already gone — fine, we're deleting it either way */ }
                }
                del.run(row.scryfall_id, row.type, row.face);
                freed += (row.bytes || 0);
                culled++;
            } catch (e) {
                vLog('DISK_AUDIT_ERR', `Failed to cull cached image ${row.scryfall_id}/${row.type}/${row.face}: ${e.message}`);
            }
        }
    });

    stats.diskCacheBytesUsed = Math.max(0, totalBytes - freed);
    if (culled > 0) vLog('DISK_AUDIT', `Culled ${culled} least-used cached image(s), freeing ${formatBytes(freed)}.`);
    return { culled, freedBytes: freed };
}

const ARCHIVE_SOURCE_DIRS = [BACKUP_MTGJSON_DIR, BACKUP_MANAPOOL_DIR, BACKUP_SCRYFALL_DIR];

/** Gathers every cullable archive unit (individual snapshot files, whole
 * dated backup-source folders) with age + size, always excluding the
 * single newest of each so at least one restore point / rehydration
 * source per source always survives regardless of budget pressure. */
async function collectArchiveCullCandidates() {
    const candidates = [];

    // Never cull index 0 — the newest snapshot is the last line of defence.
    for (const snap of (await listSnapshots()).slice(1)) {
        candidates.push({ kind: 'snapshot', label: path.basename(snap.path), path: snap.path, mtimeMs: snap.mtimeMs, bytes: 0 });
    }
    for (const candidate of candidates) {
        try { candidate.bytes = (await fs.stat(candidate.path)).size; } catch (e) { /* vanished mid-scan */ }
    }

    for (const sourceDir of ARCHIVE_SOURCE_DIRS) {
        try {
            const dayNames = (await fs.readdir(sourceDir)).sort().reverse(); // newest date-string first
            for (const dayName of dayNames.slice(1)) {                       // never cull the most recent dated folder
                const full = path.join(sourceDir, dayName);
                let st;
                try { st = await fs.stat(full); } catch (e) { continue; }
                if (!st.isDirectory()) continue;
                candidates.push({
                    kind: 'archive_day',
                    label: `${path.basename(sourceDir)}/${dayName}`,
                    path: full,
                    mtimeMs: st.mtimeMs,
                    bytes: await dirTotalBytes(full),
                });
            }
        } catch (e) { /* source dir may not exist yet */ }
    }

    return candidates;
}

async function computeArchiveTotalBytes() {
    let total = 0;
    for (const dir of [...ARCHIVE_SOURCE_DIRS, BACKUP_SNAPSHOT_DIR]) total += await dirTotalBytes(dir);
    return total;
}

async function auditArchiveBudget() {
    const nothing = { culled: 0, freedBytes: 0 };

    let totalBytes = 0;
    try { totalBytes = await computeArchiveTotalBytes(); }
    catch (e) { vLog('DISK_AUDIT_ERR', `Could not compute archive size: ${e.message}`); return nothing; }

    stats.diskArchiveBytesUsed = totalBytes;
    const toFree = bytesOverBudget(totalBytes, DISK_BUDGET_ARCHIVE_BYTES);
    if (toFree === 0) return nothing;

    vLog('DISK_AUDIT', `Backup/snapshot archive (${formatBytes(totalBytes)}) is over budget (${formatBytes(DISK_BUDGET_ARCHIVE_BYTES)}). Culling oldest first to free ~${formatBytes(toFree)}...`);

    const candidates = await collectArchiveCullCandidates();
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first, snapshots and archive-day folders mixed together

    let culled = 0;
    let freed = 0;
    for (const c of candidates) {
        if (freed >= toFree) break;
        try {
            if (c.kind === 'snapshot') await fs.unlink(c.path);
            else await fs.rm(c.path, { recursive: true, force: true });
            freed += c.bytes;
            culled++;
            vLog('DISK_AUDIT', `Culled ${c.kind === 'snapshot' ? 'snapshot' : 'archive day'} ${c.label} (${formatBytes(c.bytes)}).`);
        } catch (e) {
            vLog('DISK_AUDIT_ERR', `Failed to cull ${c.label}: ${e.message}`);
        }
    }

    stats.diskArchiveBytesUsed = Math.max(0, totalBytes - freed);
    return { culled, freedBytes: freed };
}

let isDiskAuditing = false;
async function runDiskSpaceAudit() {
    if (isDiskAuditing) { vLog('DISK_AUDIT', 'Disk space audit already in progress; skipping overlapping run.'); return; }
    isDiskAuditing = true;
    try {
        const cacheResult = await auditImageCacheBudget();
        const archiveResult = await auditArchiveBudget();
        const totalCulled = cacheResult.culled + archiveResult.culled;
        const totalFreed = cacheResult.freedBytes + archiveResult.freedBytes;

        stats.imagesCulledForSpace += cacheResult.culled;
        stats.archiveItemsCulledForSpace += archiveResult.culled;
        stats.bytesFreedForSpace += totalFreed;
        stats.lastDiskAuditAt = Date.now();
        stats.diskAuditStatus = totalCulled > 0 ? `Culled ${totalCulled} item(s), freed ${formatBytes(totalFreed)}` : 'Within budget';

        if (totalCulled > 0) {
            auditLog('INFO', 'DISK_AUDIT_SUCCESS', `Disk space audit culled ${cacheResult.culled} image(s) and ${archiveResult.culled} archive item(s), freeing ${formatBytes(totalFreed)} total.`);
            updateCounts();
        }
    } catch (err) {
        stats.diskAuditStatus = `Error: ${err.message}`;
        auditLog('ERROR', 'DISK_AUDIT_ERR', `Disk space audit failed: ${err.message}`);
    } finally {
        isDiskAuditing = false;
        updateUI();
    }
}

// ============================================================================
// SECTION 9: MAPPING HELPERS (MTGJSON + Scryfall) & BACKUP-DRIVEN REHYDRATION
// ============================================================================
const COLOR_BITS = { W: 1, U: 2, B: 4, R: 8, G: 16 };

function colorsToMask(colorArr) {
    if (!Array.isArray(colorArr)) return 0;
    let mask = 0;
    for (const c of colorArr) { if (COLOR_BITS[c]) mask |= COLOR_BITS[c]; }
    return mask;
}

function parseNumOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
}

/** Most recent value from an MTGJSON {date: price} block. */
function extractLatestPrice(priceBlock) {
    if (!priceBlock) return 0;
    const dates = Object.keys(priceBlock).sort();
    if (dates.length === 0) return 0;
    return priceBlock[dates[dates.length - 1]] || 0;
}

/** Comma-joined string from an array field, or null. Scryfall stores a
 *  dozen fields this way and every one repeated the same ternary. */
function joinOrNull(value) { return Array.isArray(value) ? value.join(',') : null; }

/**
 * Maps one MTGJSON card record into a row for the shared `cards` table.
 * Only columns MTGJSON can plausibly know about are included in the
 * returned object; the corresponding UPSERT statement (see
 * UPSERT_FROM_MTGJSON_SQL) only touches those columns, using
 * COALESCE(excluded.col, cards.col) so a value already contributed by
 * Scryfall/another source is never clobbered with a null just because this
 * source doesn't know that field.
 */
function mapMtgjsonCardToRow(card, syncId) {
    let priceUsd = 0;
    let priceUsdFoil = 0;
    try {
        const paper = card.prices && card.prices.paper;
        if (paper) {
            if (paper.tcgplayer) {
                priceUsd = extractLatestPrice(paper.tcgplayer.retail && paper.tcgplayer.retail.normal);
                priceUsdFoil = extractLatestPrice(paper.tcgplayer.retail && paper.tcgplayer.retail.foil);
            }
            if (!priceUsd && paper.cardkingdom) {
                priceUsd = extractLatestPrice(paper.cardkingdom.retail && paper.cardkingdom.retail.normal);
            }
        }
    } catch (e) { /* price block malformed — not fatal, just skip pricing for this card */ }

    return {
        scryfall_id: card.identifiers.scryfallId,
        mtgjson_uuid: card.uuid || null,
        name: card.name || null,
        set_code: card.setCode || null,
        set_name: card.setName || null,
        collector_number: card.number || null,
        rarity: card.rarity || null,
        type_line: card.type || null,
        mana_cost: card.manaCost || null,
        cmc: typeof card.manaValue === 'number' ? card.manaValue : (typeof card.convertedManaCost === 'number' ? card.convertedManaCost : null),
        colors: joinOrNull(card.colors),
        layout: card.layout || null,
        artist: card.artist || null,
        oracle_text: card.text || null,
        price_usd: priceUsd || null,
        price_usd_foil: priceUsdFoil || null,
        mtgjson_data: safeStringifyBounded(card, MAX_RAW_CARD_BYTES),
        updated_at: Date.now(),
        source_sync_id: syncId,
    };
}

const UPSERT_FROM_MTGJSON_SQL = `
    INSERT INTO cards (scryfall_id, mtgjson_uuid, name, set_code, set_name, collector_number,
        rarity, type_line, mana_cost, cmc, colors, layout, artist, oracle_text,
        price_usd, price_usd_foil, mtgjson_data, updated_at, source_sync_id)
    VALUES (@scryfall_id, @mtgjson_uuid, @name, @set_code, @set_name, @collector_number,
        @rarity, @type_line, @mana_cost, @cmc, @colors, @layout, @artist, @oracle_text,
        @price_usd, @price_usd_foil, @mtgjson_data, @updated_at, @source_sync_id)
    ON CONFLICT(scryfall_id) DO UPDATE SET
        mtgjson_uuid = COALESCE(excluded.mtgjson_uuid, cards.mtgjson_uuid),
        name = COALESCE(excluded.name, cards.name),
        set_code = COALESCE(excluded.set_code, cards.set_code),
        set_name = COALESCE(excluded.set_name, cards.set_name),
        collector_number = COALESCE(excluded.collector_number, cards.collector_number),
        rarity = COALESCE(excluded.rarity, cards.rarity),
        type_line = COALESCE(excluded.type_line, cards.type_line),
        mana_cost = COALESCE(excluded.mana_cost, cards.mana_cost),
        cmc = COALESCE(excluded.cmc, cards.cmc),
        colors = COALESCE(excluded.colors, cards.colors),
        layout = COALESCE(excluded.layout, cards.layout),
        artist = COALESCE(excluded.artist, cards.artist),
        oracle_text = COALESCE(excluded.oracle_text, cards.oracle_text),
        price_usd = COALESCE(excluded.price_usd, cards.price_usd),
        price_usd_foil = COALESCE(excluded.price_usd_foil, cards.price_usd_foil),
        mtgjson_data = excluded.mtgjson_data,
        updated_at = excluded.updated_at,
        source_sync_id = excluded.source_sync_id
`;

/**
 * Maps one raw Scryfall card object (from bulk data OR the single-card API
 * — same shape) into a row covering the FULL comprehensive column set.
 * Scryfall is treated as the most complete single source, so its UPSERT
 * touches nearly every column; COALESCE still protects against a
 * partially-null record (e.g. a transform card missing top-level
 * oracle_text) from wiping out a good value contributed earlier.
 */
function mapScryfallCardToRow(card, syncId) {
    const faces = Array.isArray(card.card_faces) ? card.card_faces : null;
    const face0 = faces && faces.length > 0 ? faces[0] : null;
    // Top-level value wins; otherwise fall back to face data. Multi-face text
    // fields are joined so a DFC's full text is searchable from one row.
    const joinFaces = (key) => (faces ? faces.map((f) => f[key] || '').filter(Boolean).join('\n//\n') : null);
    const fromFace = (key) => (card[key] != null ? card[key] : (face0 ? face0[key] : null));

    const oracleText = card.oracle_text != null ? card.oracle_text : joinFaces('oracle_text');
    const flavorText = card.flavor_text != null ? card.flavor_text : joinFaces('flavor_text');
    const power = fromFace('power');
    const toughness = fromFace('toughness');
    const loyalty = fromFace('loyalty');
    // Art tags (Section 12) join against illustration_id — Scryfall puts this
    // at the top level for single-faced cards, or per-face for DFCs (each face
    // can have its own separate illustration).
    const illustrationId = card.illustration_id || (face0 ? face0.illustration_id : null) || null;
    const prices = card.prices || {};

    return {
        scryfall_id: card.id,
        oracle_id: card.oracle_id || null,
        illustration_id: illustrationId,
        name: card.name || null,
        lang: card.lang || null,
        set_code: card.set || null,
        set_name: card.set_name || null,
        set_type: card.set_type || null,
        collector_number: card.collector_number || null,
        rarity: card.rarity || null,
        type_line: card.type_line || null,
        mana_cost: fromFace('mana_cost') || null,
        cmc: typeof card.cmc === 'number' ? card.cmc : null,
        colors: joinOrNull(card.colors),
        color_identity: joinOrNull(card.color_identity),
        color_mask: colorsToMask(card.colors),
        identity_mask: colorsToMask(card.color_identity),
        produced_mana: joinOrNull(card.produced_mana),
        produced_mana_mask: Array.isArray(card.produced_mana) ? colorsToMask(card.produced_mana) : null,
        color_indicator: joinOrNull(card.color_indicator),
        color_indicator_mask: Array.isArray(card.color_indicator) ? colorsToMask(card.color_indicator) : null,
        keywords: joinOrNull(card.keywords),
        power: power != null ? String(power) : null,
        power_num: parseNumOrNull(power),
        toughness: toughness != null ? String(toughness) : null,
        toughness_num: parseNumOrNull(toughness),
        loyalty: loyalty != null ? String(loyalty) : null,
        loyalty_num: parseNumOrNull(loyalty),
        layout: card.layout || null,
        artist: card.artist || (face0 ? face0.artist : null) || null,
        oracle_text: oracleText || null,
        flavor_text: flavorText || null,
        legalities: card.legalities ? safeStringifyBounded(card.legalities, 4096) : null,
        games: joinOrNull(card.games),
        reserved: card.reserved ? 1 : 0,
        foil: card.foil ? 1 : 0,
        nonfoil: card.nonfoil ? 1 : 0,
        full_art: card.full_art ? 1 : 0,
        textless: card.textless ? 1 : 0,
        promo: card.promo ? 1 : 0,
        variation: card.variation ? 1 : 0,
        border_color: card.border_color || null,
        frame: card.frame || null,
        released_at: card.released_at || null,
        edhrec_rank: typeof card.edhrec_rank === 'number' ? card.edhrec_rank : null,
        penny_rank: typeof card.penny_rank === 'number' ? card.penny_rank : null,
        watermark: card.watermark || null,
        price_usd: prices.usd ? parseFloat(prices.usd) : null,
        price_usd_foil: prices.usd_foil ? parseFloat(prices.usd_foil) : null,
        price_eur: prices.eur ? parseFloat(prices.eur) : null,
        scryfall_data: safeStringifyBounded(card, MAX_RAW_CARD_BYTES),
        updated_at: Date.now(),
        source_sync_id: syncId,
        scryfall_synced_at: Date.now(),
    };
}

const UPSERT_FROM_SCRYFALL_SQL = `
    INSERT INTO cards (scryfall_id, oracle_id, illustration_id, name, lang, set_code, set_name, set_type, collector_number,
        rarity, type_line, mana_cost, cmc, colors, color_identity, color_mask, identity_mask,
        produced_mana, produced_mana_mask, color_indicator, color_indicator_mask, keywords,
        power, power_num, toughness, toughness_num, loyalty, loyalty_num, layout, artist, oracle_text,
        flavor_text, legalities, games, reserved, foil, nonfoil, full_art, textless, promo, variation,
        border_color, frame, released_at, edhrec_rank, penny_rank, watermark, price_usd, price_usd_foil,
        price_eur, scryfall_data, updated_at, source_sync_id, scryfall_synced_at)
    VALUES (@scryfall_id, @oracle_id, @illustration_id, @name, @lang, @set_code, @set_name, @set_type, @collector_number,
        @rarity, @type_line, @mana_cost, @cmc, @colors, @color_identity, @color_mask, @identity_mask,
        @produced_mana, @produced_mana_mask, @color_indicator, @color_indicator_mask, @keywords,
        @power, @power_num, @toughness, @toughness_num, @loyalty, @loyalty_num, @layout, @artist, @oracle_text,
        @flavor_text, @legalities, @games, @reserved, @foil, @nonfoil, @full_art, @textless, @promo, @variation,
        @border_color, @frame, @released_at, @edhrec_rank, @penny_rank, @watermark, @price_usd, @price_usd_foil,
        @price_eur, @scryfall_data, @updated_at, @source_sync_id, @scryfall_synced_at)
    ON CONFLICT(scryfall_id) DO UPDATE SET
        oracle_id = COALESCE(excluded.oracle_id, cards.oracle_id),
        illustration_id = COALESCE(excluded.illustration_id, cards.illustration_id),
        name = COALESCE(excluded.name, cards.name),
        lang = COALESCE(excluded.lang, cards.lang),
        set_code = COALESCE(excluded.set_code, cards.set_code),
        set_name = COALESCE(excluded.set_name, cards.set_name),
        set_type = COALESCE(excluded.set_type, cards.set_type),
        collector_number = COALESCE(excluded.collector_number, cards.collector_number),
        rarity = COALESCE(excluded.rarity, cards.rarity),
        type_line = COALESCE(excluded.type_line, cards.type_line),
        mana_cost = COALESCE(excluded.mana_cost, cards.mana_cost),
        cmc = COALESCE(excluded.cmc, cards.cmc),
        colors = COALESCE(excluded.colors, cards.colors),
        color_identity = COALESCE(excluded.color_identity, cards.color_identity),
        color_mask = COALESCE(excluded.color_mask, cards.color_mask),
        identity_mask = COALESCE(excluded.identity_mask, cards.identity_mask),
        produced_mana = COALESCE(excluded.produced_mana, cards.produced_mana),
        produced_mana_mask = COALESCE(excluded.produced_mana_mask, cards.produced_mana_mask),
        color_indicator = COALESCE(excluded.color_indicator, cards.color_indicator),
        color_indicator_mask = COALESCE(excluded.color_indicator_mask, cards.color_indicator_mask),
        keywords = COALESCE(excluded.keywords, cards.keywords),
        power = COALESCE(excluded.power, cards.power),
        power_num = COALESCE(excluded.power_num, cards.power_num),
        toughness = COALESCE(excluded.toughness, cards.toughness),
        toughness_num = COALESCE(excluded.toughness_num, cards.toughness_num),
        loyalty = COALESCE(excluded.loyalty, cards.loyalty),
        loyalty_num = COALESCE(excluded.loyalty_num, cards.loyalty_num),
        layout = COALESCE(excluded.layout, cards.layout),
        artist = COALESCE(excluded.artist, cards.artist),
        oracle_text = COALESCE(excluded.oracle_text, cards.oracle_text),
        flavor_text = COALESCE(excluded.flavor_text, cards.flavor_text),
        legalities = COALESCE(excluded.legalities, cards.legalities),
        games = COALESCE(excluded.games, cards.games),
        reserved = COALESCE(excluded.reserved, cards.reserved),
        foil = COALESCE(excluded.foil, cards.foil),
        nonfoil = COALESCE(excluded.nonfoil, cards.nonfoil),
        full_art = COALESCE(excluded.full_art, cards.full_art),
        textless = COALESCE(excluded.textless, cards.textless),
        promo = COALESCE(excluded.promo, cards.promo),
        variation = COALESCE(excluded.variation, cards.variation),
        border_color = COALESCE(excluded.border_color, cards.border_color),
        frame = COALESCE(excluded.frame, cards.frame),
        released_at = COALESCE(excluded.released_at, cards.released_at),
        edhrec_rank = COALESCE(excluded.edhrec_rank, cards.edhrec_rank),
        penny_rank = COALESCE(excluded.penny_rank, cards.penny_rank),
        watermark = COALESCE(excluded.watermark, cards.watermark),
        price_usd = COALESCE(excluded.price_usd, cards.price_usd),
        price_usd_foil = COALESCE(excluded.price_usd_foil, cards.price_usd_foil),
        price_eur = COALESCE(excluded.price_eur, cards.price_eur),
        scryfall_data = excluded.scryfall_data,
        updated_at = excluded.updated_at,
        source_sync_id = excluded.source_sync_id,
        scryfall_synced_at = excluded.scryfall_synced_at
`;

// Array fields that expand into prefixed tags, and boolean flags that become
// bare ones. Declared as data so adding a tag is a one-line change.
// `lower` is per-field on purpose and is NOT an oversight to tidy up:
// keywords are normalised to lowercase, frame_effects/promo_types are stored
// exactly as Scryfall publishes them. Insertion order below is also
// deliberate — it is the order tags come back out of the API.
const TAG_ARRAY_FIELDS = [
    { field: 'keywords', prefix: 'keyword', lower: true },
    { field: 'frame_effects', prefix: 'frame', lower: false },
    { field: 'promo_types', prefix: 'promo', lower: false },
];
const TAG_FLAG_FIELDS = ['full_art', 'textless', 'reserved', 'oversized', 'digital'];

function deriveMetadataTags(card) {
    const tags = new Set();
    try {
        const addArray = ({ field, prefix, lower }) => {
            if (!Array.isArray(card[field])) return;
            for (const value of card[field]) tags.add(`${prefix}:${lower ? String(value).toLowerCase() : value}`);
        };
        addArray(TAG_ARRAY_FIELDS[0]);                          // keywords
        if (card.set_type) tags.add(`settype:${card.set_type}`);
        addArray(TAG_ARRAY_FIELDS[1]);                          // frame_effects
        addArray(TAG_ARRAY_FIELDS[2]);                          // promo_types
        if (card.border_color) tags.add(`border:${card.border_color}`);
        for (const field of TAG_FLAG_FIELDS) if (card[field]) tags.add(field);
        if (card.booster === false) tags.add('non_booster');
    } catch (e) { /* tag derivation is a nice-to-have; never fail the ingest over it */ }
    return [...tags];
}

function upsertCardTags(scryfallId, tags, source) {
    if (!tags || tags.length === 0) return;
    try {
        const stmt = db.prepare('INSERT INTO card_tags (scryfall_id, tag, source) VALUES (?, ?, ?) ON CONFLICT(scryfall_id, tag) DO NOTHING');
        db.transaction((list) => { for (const t of list) stmt.run(scryfallId, t, source); })(tags);
    } catch (e) {
        vLog('TAGS_ERR', `Failed to upsert tags for ${scryfallId}: ${e.message}`);
    }
}

// ----------------------------------------------------------------------------
// Backup-driven rehydration: repopulate missing `cards` rows straight from
// whatever local archives are on disk, with no network required. Used at
// boot when the card table looks suspiciously empty, and as a last-resort
// fallback when every snapshot has failed to restore.
// ----------------------------------------------------------------------------

/** Newest dated backup folder containing a file with `matchExt`, or null. */
async function findLatestBackupFile(dir, matchExt) {
    try {
        for (const dateDir of (await fs.readdir(dir)).sort().reverse()) {
            const full = path.join(dir, dateDir);
            const stat = await fs.stat(full).catch(() => null);
            if (!stat || !stat.isDirectory()) continue;
            const files = (await fs.readdir(full)).filter((f) => f.endsWith(matchExt));
            if (files.length > 0) return path.join(full, files[0]);
        }
    } catch (e) { /* backup dir may not exist yet */ }
    return null;
}

// The two archive formats differ only in these five values. They used to be
// two ~55-line functions that were otherwise character-for-character
// identical; now they are two table entries and one function.
const ARCHIVE_SOURCES = [
    {
        label: 'MTGJSON',
        dir: BACKUP_MTGJSON_DIR,
        ext: '.json.gz',
        jsonPath: 'data.*.cards.*',
        batchSize: MTGJSON_BATCH_SIZE,
        sql: UPSERT_FROM_MTGJSON_SQL,
        idOf: (card) => card && card.identifiers && card.identifiers.scryfallId,
        map: mapMtgjsonCardToRow,
    },
    {
        label: 'Scryfall',
        dir: BACKUP_SCRYFALL_DIR,
        ext: '.json.gz',
        jsonPath: '*',
        batchSize: SCRYFALL_BATCH_SIZE,
        sql: UPSERT_FROM_SCRYFALL_SQL,
        idOf: (card) => card && card.id,
        map: mapScryfallCardToRow,
    },
];

/**
 * Salvages every card present in a local archive but missing from the live
 * table. Deliberately additive: the `filter` runs inside the transaction and
 * skips anything already present, so this can never overwrite good data, and
 * `skipRowErrors` means one unreadable record costs one card rather than the
 * whole recovery pass. `tolerant` streaming means a truncated archive yields
 * everything up to the damage instead of throwing it all away.
 */
async function patchMissingCardsFromArchive(source, gzPath) {
    const exists = db.prepare('SELECT 1 FROM cards WHERE scryfall_id = ?');
    const writer = new BatchWriter(db, source.sql, {
        size: source.batchSize,
        filter: (row) => !exists.get(row.scryfall_id),
        skipRowErrors: true,
    });

    const counts = await streamJsonPath(gzPath, source.jsonPath, (card) => {
        const id = source.idOf(card);
        if (!id || !UUID_RE.test(id)) return;
        writer.push(source.map(card, 'backup-patch'));
    }, {
        gunzip: true,
        tolerant: true,
        onRecordError: (err) => vLog('REHYDRATE_RECORD_ERR', `Skipped one malformed ${source.label} archive record: ${err.message}`),
    });
    writer.flush();

    vLog('REHYDRATE', `${source.label} archive scan complete: ${counts.scanned} scanned, ${writer.written} patched, ${counts.errors + writer.errors} skipped-malformed${counts.truncated ? ', archive ended early (truncated)' : ''}.`);
    return writer.written;
}

async function rehydrateFromBackups() {
    let totalPatched = 0;

    for (const source of ARCHIVE_SOURCES) {
        const archive = await findLatestBackupFile(source.dir, source.ext);
        if (!archive) {
            vLog('REHYDRATE', `No local ${source.label} backup archive found.`);
            continue;
        }
        vLog('REHYDRATE', `Rehydrating from local ${source.label} archive: ${path.relative(ROOT_DIR, archive)}`);
        try {
            totalPatched += await withTimeout(
                patchMissingCardsFromArchive(source, archive),
                BOOT_REHYDRATE_TIMEOUT_MS,
                `rehydrate-${source.label.toLowerCase()}`
            );
        } catch (e) {
            vLog('REHYDRATE_ERR', `${source.label} archive rehydration failed/timed out: ${e.message}`);
        }
    }

    stats.patchedFromBackup += totalPatched;
    if (totalPatched > 0) auditLog('INFO', 'REHYDRATE_SUCCESS', `Rehydration complete. Patched ${totalPatched} missing card(s) from local backups.`);

    // Last-resort ManaPool recovery: only attempted when the live table
    // looks genuinely empty (not on every boot — the ledger can grow large
    // over months of operation, so this is deliberately not a routine
    // check). This is the one dataset that can never be re-fetched once
    // lost, so if the DB lost it, the ledger is the only way back.
    try {
        const liveSalesCount = db.prepare('SELECT COUNT(*) AS cnt FROM manapool_sales').get().cnt;
        if (liveSalesCount === 0 && manapoolLedger.exists()) {
            vLog('REHYDRATE', 'manapool_sales table is empty but a sales ledger exists locally — restoring from it (no network needed)...');
            const ledgerResult = await withTimeout(restoreManapoolFromLedger(), BOOT_REHYDRATE_TIMEOUT_MS, 'rehydrate-manapool-ledger');
            if (ledgerResult.restored > 0) {
                auditLog('INFO', 'LEDGER_RESTORE_SUCCESS', `Restored ${ledgerResult.restored} sale(s) from the permanent ManaPool ledger.`);
            }
        }
    } catch (e) { vLog('REHYDRATE_ERR', `ManaPool ledger restore failed/timed out: ${e.message}`); }

    updateCounts();
    return totalPatched;
}

// ============================================================================
// SECTION 10: MTGJSON SYNC PIPELINE
// ============================================================================
/** gzip a file to `destPath` atomically, and write a .sha256 sidecar. */
async function archiveGzipped(srcPath, destPath, { level = 6 } = {}) {
    const tmp = destPath + '.part';
    try {
        await pipeline(fsSync.createReadStream(srcPath), zlib.createGzip({ level }), fsSync.createWriteStream(tmp));
        await fs.rename(tmp, destPath);
    } catch (err) {
        await fs.unlink(tmp).catch(() => {});
        throw err;
    }
    const sha = await fileSha256(destPath);
    await fs.writeFile(destPath + '.sha256', sha + '\n');
    return { sha, bytes: fsSync.statSync(destPath).size };
}

async function checkMtgJsonSync(force = false) {
    try {
        vLog('STAGE1_MTGJSON', 'Initialize MTGJSON Sync Protocol & SHA256 Verification');
        stats.mtgjsonState = 'Checking SHA'; updateUI();

        const resSha = await fetch(MTGJSON_SHA_API);
        if (!resSha.ok) throw new Error(`HTTP ${resSha.status} fetching remote sha256`);
        const remoteSha = (await resSha.text()).trim().split(/\s+/)[0];
        vLog('MTGJSON_NET', `Remote SHA acquired: ${remoteSha}`);

        if (!force && getSyncState('mtgjson_sha256') === remoteSha) {
            stats.mtgjsonState = 'Up to Date'; updateUI();
            vLog('MTGJSON', 'Local dataset SHA matches remote. Skipping download — no changes upstream.');
            return;
        }

        vLog('STAGE2_MTGJSON', 'Fetch Master Payload (atomic: temp -> verify -> rename)');
        stats.mtgjsonState = 'Downloading'; updateUI();

        const today = todayStamp();
        const backupDayDir = path.join(BACKUP_MTGJSON_DIR, today);
        const tmpPath = path.join(TMP_DIR, `AllPrintings_${Date.now()}.json`);

        const dlResult = await transfers.run('mtgjson', 'MTGJSON Master', (onProgress) =>
            downloadAtomic(MTGJSON_API, tmpPath, { timeoutMs: DEFAULT_OP_TIMEOUT_MS, onProgress }));

        addHistory('MTGJSON Master', formatBytes(dlResult.bytes));
        vLog('MTGJSON_DL_SUCCESS', `Download verified complete (${formatBytes(dlResult.bytes)}). Computed SHA256: ${dlResult.sha256}`);

        if (dlResult.sha256 !== remoteSha) {
            auditLog('ERROR', 'MTGJSON_SHA_MISMATCH', `Downloaded SHA256 (${dlResult.sha256}) does not match published (${remoteSha}). Refusing to ingest a payload we can't verify.`);
            await fs.unlink(tmpPath).catch(() => {});
            stats.mtgjsonState = 'SHA Mismatch (Aborted)'; updateUI();
            return;
        }
        vLog('MTGJSON_VERIFY_OK', 'SHA256 verified against MTGJSON-published hash. Payload is trusted.');

        vLog('STAGE3_MTGJSON', 'Archiving verified payload (gzip) before ingestion');
        await fs.mkdir(backupDayDir, { recursive: true });
        const gzBackupPath = path.join(backupDayDir, 'AllPrintings.json.gz');
        try {
            const archived = await archiveGzipped(tmpPath, gzBackupPath);
            vLog('MTGJSON_ARCHIVE', `Backup archived to ${path.relative(ROOT_DIR, gzBackupPath)} (${formatBytes(archived.bytes)}).`);
        } catch (archiveErr) {
            vLog('MTGJSON_ARCHIVE_ERR', `Failed to archive payload before ingest (continuing with ingest anyway, but this backup cycle's archive is missing): ${archiveErr.message}`);
        }

        vLog('STAGE4_MTGJSON', 'Stream-Parse & DB Batch Ingestion (snapshot-guarded)');
        stats.mtgjsonState = 'Ingesting Data'; updateUI();
        const syncId = `mtgjson_${Date.now()}`;

        await withSnapshotGuard('mtgjson_ingest', async () => {
            const writer = new BatchWriter(db, UPSERT_FROM_MTGJSON_SQL, { size: MTGJSON_BATCH_SIZE });
            let skipped = 0;
            let ingested = 0;

            vLog('STREAM_INIT', `Opening read stream for verified MTGJSON payload: ${tmpPath}`);
            const counts = await streamJsonPath(tmpPath, 'data.*.cards.*', (card, stream) => {
                if (!card || !card.identifiers || !card.identifiers.scryfallId || !UUID_RE.test(card.identifiers.scryfallId)) {
                    skipped++;
                    return;
                }
                ingested++;
                if (ingested % 10000 === 0) {
                    const mem = process.memoryUsage();
                    vLog('PARSE_VERBOSE', `[MTGJSON] Parsed card #${ingested} (${card.name}). Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)} MB`);
                }
                // Passing the stream routes the flush through pauseFlushResume,
                // keeping the TUI and HTTP responsive during a long ingest.
                if (writer.push(mapMtgjsonCardToRow(card, syncId), stream)) updateCounts();
            }, {
                onRecordError: (err) => vLog('MTGJSON_RECORD_ERR', `Skipped one malformed MTGJSON record: ${err.message}`),
            });

            writer.flush();
            updateCounts();
            vLog('MTGJSON', `Streaming parse complete. Ingested ${ingested}, skipped ${skipped} (no valid Scryfall UUID), ${counts.errors} malformed.`);
        });

        await fs.unlink(tmpPath).catch((e) => vLog('MTGJSON_CLEANUP_WARN', `Could not remove temp file: ${e.message}`));

        setSyncState('mtgjson_sha256', remoteSha);
        setSyncState('mtgjson_last_sync', String(Date.now()));
        stats.mtgjsonState = 'Idle (Synced)';
        stats.lastMtgjsonSyncAt = Date.now();
        updateUI();
        auditLog('INFO', 'MTGJSON_SUCCESS', 'MTGJSON sync completed successfully.');
        runSelfAudit().catch((e) => vLog('AUDIT_ERR', e.message));
    } catch (err) {
        transfers.end('mtgjson');
        stats.mtgjsonState = 'Error (will retry)'; updateUI();
        auditLog('ERROR', 'MTGJSON_ERR', `Sync failure: ${err.message}`);
    }
}

// ============================================================================
// SECTION 11: MANAPOOL SYNC PIPELINE + IMPORT COMPLETENESS AUDIT
// ============================================================================
const CONDITION_LABELS = { DMG: 'Damaged', HP: 'Heavily Played', MP: 'Moderately Played', LP: 'Lightly Played', NM: 'Near Mint' };
const MANAPOOL_PRICE_FIELDS = [
    { field: 'price_cents_nm', condition: 'NM', foil: 0 },
    { field: 'price_cents_lp_plus', condition: 'LP+', foil: 0 },
    { field: 'price_cents', condition: 'PLD', foil: 0 },
    { field: 'price_cents_nm_foil', condition: 'NM', foil: 1 },
    { field: 'price_cents_lp_plus_foil', condition: 'LP+', foil: 1 },
    { field: 'price_cents_foil', condition: 'PLD', foil: 1 },
    { field: 'price_cents_nm_etched', condition: 'NM (etched)', foil: 1 },
    { field: 'price_cents_lp_plus_etched', condition: 'LP+ (etched)', foil: 1 },
    { field: 'price_cents_etched', condition: 'PLD (etched)', foil: 1 },
];

const INSERT_SALE_SQL = `
    INSERT INTO manapool_sales (id, scryfall_id, date, price, condition, foil, language, quantity, raw_data, source_date, ingested_at)
    VALUES (@id, @scryfall_id, @date, @price, @condition, @foil, @language, @quantity, @raw_data, @source_date, @ingested_at)
    ON CONFLICT(id) DO NOTHING
`;

function dayStartTimestamp(sourceDateStr) {
    const t = Date.parse(`${sourceDateStr}T00:00:00.000Z`);
    return Number.isFinite(t) ? t : Date.now();
}

/** Stable hash used as the manapool_sales primary key. */
function saleId(parts) { return crypto.createHash('md5').update(parts.join('-')).digest('hex'); }

/**
 * Expands one ManaPool catalog entry (root shape: {"data":[<card>,...]},
 * confirmed via live inspection) into zero or more `manapool_sales` rows.
 * Preferred source is each variant's `recent_sales[]` — genuine historical
 * transactions with real timestamps. When a card has no recorded sales yet
 * (common for low-volume cards), falls back to the flat price_cents ladder
 * as a single dated snapshot so we still capture *something* for every
 * card, every day.
 */
function expandManapoolEntryToRows(scryfallId, entry, sourceDate) {
    const rows = [];
    if (!entry || typeof entry !== 'object') return rows;
    const dayTs = dayStartTimestamp(sourceDate);

    if (Array.isArray(entry.variants) && entry.variants.length > 0) {
        for (const variant of entry.variants) {
            try {
                if (!variant || typeof variant !== 'object') continue;
                if (!Array.isArray(variant.recent_sales) || variant.recent_sales.length === 0) continue;

                const condition = CONDITION_LABELS[variant.condition_id] || variant.condition_id || 'NM';
                const foil = (variant.finish_id === 'FO' || variant.finish_id === 'ET') ? 1 : 0;
                const language = variant.language_id || 'EN';

                // BUGFIX (found via live testing): two genuinely separate sales
                // can legitimately share identical (created_at, price, quantity)
                // — e.g. a single buyer's order producing several line items
                // batched at the same timestamp. Conflict resolution is on the
                // `id` primary key alone (see the manapool_sales schema note),
                // so an `occurrence` counter is folded into the hash to keep
                // such sales as distinct rows instead of one silently
                // swallowing the other as a "dupe". The counter is
                // deterministic for a re-parse of the exact same file (same
                // array order => same occurrence numbers), so re-ingesting the
                // same day's archive still dedupes correctly against itself.
                const occurrences = new Map();
                for (const sale of variant.recent_sales) {
                    try {
                        if (!sale || typeof sale !== 'object') continue;
                        const cents = Number(sale.price);
                        if (!cents || cents <= 0) continue;
                        const saleDate = Date.parse(sale.created_at);
                        const quantity = Number(sale.quantity) > 0 ? Number(sale.quantity) : 1;
                        const dedupKey = `${sale.created_at}|${cents}|${quantity}`;
                        const occurrence = occurrences.get(dedupKey) || 0;
                        occurrences.set(dedupKey, occurrence + 1);

                        rows.push({
                            id: saleId([scryfallId, variant.product_id || variant.tcgplayer_sku_id || '', sale.created_at, cents, quantity, occurrence]),
                            scryfall_id: scryfallId,
                            date: Number.isFinite(saleDate) ? saleDate : dayTs,
                            price: cents / 100,
                            condition,
                            foil,
                            language,
                            quantity,
                            raw_data: safeStringifyBounded({ variant_product_id: variant.product_id, condition_id: variant.condition_id, finish_id: variant.finish_id, language_id: language, sale }, MAX_RAW_ORDER_BYTES),
                            source_date: sourceDate,
                            ingested_at: Date.now(),
                        });
                    } catch (e) { /* one bad sale entry never aborts the rest */ }
                }
            } catch (e) { /* one bad variant never aborts the rest */ }
        }
        if (rows.length > 0) return rows;
    }

    try {
        const baseQty = Number(entry.available_quantity) > 0 ? Number(entry.available_quantity) : 1;
        for (const { field, condition, foil } of MANAPOOL_PRICE_FIELDS) {
            const cents = entry[field];
            if (typeof cents !== 'number' || cents <= 0) continue;
            rows.push({
                id: saleId([scryfallId, sourceDate, field]),
                scryfall_id: scryfallId,
                date: dayTs,
                price: cents / 100,
                condition,
                foil,
                language: 'EN',
                quantity: baseQty,
                raw_data: safeStringifyBounded(entry, MAX_RAW_ORDER_BYTES),
                source_date: sourceDate,
                ingested_at: Date.now(),
            });
        }
    } catch (e) { /* non-fatal */ }
    return rows;
}

/** Downloads the ManaPool GZ (real gzip bytes — unlike Scryfall's API,
 * this object is served as opaque binary, so we must decompress it
 * ourselves) atomically, then decompresses it into the final dated archive
 * path, ALSO atomically. Two separate temp->rename hops means a crash at
 * any point in either the download or the decompression can never leave a
 * partial file sitting at a path a later boot would mistake for done. */
async function downloadManapoolArchive(destJsonPath) {
    const rawGzTmp = path.join(TMP_DIR, `manapool_raw_${Date.now()}.json.gz`);

    const dl = await transfers.run('manapool', 'ManaPool Catalog', (onProgress) =>
        downloadAtomic(MANAPOOL_SINGLES_GZ, rawGzTmp, { timeoutMs: DEFAULT_OP_TIMEOUT_MS, onProgress }));

    const destTmp = destJsonPath + '.part';
    try {
        await pipeline(fsSync.createReadStream(rawGzTmp), zlib.createGunzip(), fsSync.createWriteStream(destTmp));
        await fs.rename(destTmp, destJsonPath);
    } finally {
        await fs.unlink(rawGzTmp).catch(() => {});
        await fs.unlink(destTmp).catch(() => {});
    }
    return dl;
}

/** Independent, cheap, count-only pass over an archived singles.json file.
 * Never rejects — always resolves with whatever it managed to count plus a
 * `cleanEnd` flag, so callers can tell "the file is fine, here's its count"
 * apart from "the file is truncated/corrupt, here's how far we got." This
 * is intentionally a SEPARATE code path from the real ingest, so a bug in
 * one can never mask a bug in the other — true independent verification. */
async function countManapoolEntries(filePath) {
    try {
        const counts = await streamJsonPath(filePath, 'data.*', () => {}, { tolerant: true });
        return { count: counts.scanned, cleanEnd: !counts.truncated, error: counts.error };
    } catch (e) {
        return { count: 0, cleanEnd: false, error: e.message };
    }
}

/**
 * Disaster-recovery path: rebuilds manapool_sales entirely from the
 * ledger, which is the ONE copy of this data that doesn't depend on the
 * SQLite file at all. Safe to run against a partially-populated table —
 * every row uses the same `ON CONFLICT(id) DO NOTHING` as normal ingest,
 * so this is purely additive. Wired into rehydrateFromBackups() as a
 * last-resort source when the live table looks emptier than the ledger.
 */
async function restoreManapoolFromLedger() {
    if (!manapoolLedger.exists()) return { restored: 0, malformed: 0 };

    const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: MANAPOOL_BATCH_SIZE, skipRowErrors: true });
    const result = await manapoolLedger.replay((row) => writer.push(row));
    writer.flush();

    vLog('LEDGER', `Restore from ledger complete: ${writer.written} row(s) restored, ${result.malformed} malformed line(s) skipped.`);
    return { restored: writer.written, malformed: result.malformed };
}

function ingestManapoolFile(singlesPath, sourceDate) {
    return withSnapshotGuard('manapool_ingest', async () => {
        let cardsScanned = 0;
        let confirmedReading = false;

        // Every genuinely-new sale (ON CONFLICT DO NOTHING actually inserted,
        // not a dupe) is mirrored into the permanent JSONL ledger as it lands.
        // Fire-and-forget: the ledger append is never awaited inline with the
        // transaction, so a slow disk cannot stall ingestion.
        const writer = new BatchWriter(db, INSERT_SALE_SQL, {
            size: MANAPOOL_BATCH_SIZE,
            onFlush: ({ accepted }) => {
                manapoolLedger.append(accepted, (err, count) =>
                    vLog('LEDGER_ERR', `Failed to append ${count} row(s) to the ManaPool sales ledger: ${err.message}`));
            },
        });

        vLog('STREAM_INIT', `Opening read stream for ManaPool singles catalog: ${singlesPath}`);
        const counts = await streamJsonPath(singlesPath, 'data.*', (entry, stream) => {
            cardsScanned++;
            if (!confirmedReading) {
                confirmedReading = true;
                vLog('MANAPOOL', 'Catalog stream confirmed readable — beginning import.');
            }
            if (cardsScanned % 5000 === 0) {
                const mem = process.memoryUsage();
                vLog('PARSE_VERBOSE', `[MANAPOOL] Scanned ${cardsScanned}. New: ${writer.written}, dupes: ${writer.skipped}. Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)} MB`);
            }
            if (!entry || typeof entry !== 'object') return;

            const scryfallId = String(entry.scryfall_id || entry.scryfallId || '').toLowerCase();
            if (!scryfallId || !UUID_RE.test(scryfallId)) return;

            for (const row of expandManapoolEntryToRows(scryfallId, entry, sourceDate)) {
                if (writer.push(row, stream)) updateCounts();
            }
        }, {
            onRecordError: (err) => vLog('MANAPOOL_RECORD_ERR', `Skipped one malformed catalog entry: ${err.message}`),
        });

        writer.flush();
        updateCounts();

        const result = {
            cardsScanned,
            newSalesAdded: writer.written,
            dupesSkipped: writer.skipped,
            recordErrors: counts.errors,
        };
        vLog('MANAPOOL_PARSE', `Ingestion complete. Scanned ${result.cardsScanned}, added ${result.newSalesAdded}, dupes ${result.dupesSkipped}, malformed ${result.recordErrors}.`);
        return result;
    });
}

function recordManapoolImportAudit(date, fileEntryCount, ingestResult) {
    try {
        db.prepare(`
            INSERT INTO import_audit (date, source, file_entry_count, imported_count, skipped_count, expected_row_total, status, checked_at)
            VALUES (?, 'manapool', ?, ?, ?, ?, ?, ?)
            ON CONFLICT(date, source) DO UPDATE SET
                file_entry_count = excluded.file_entry_count,
                imported_count = excluded.imported_count,
                skipped_count = excluded.skipped_count,
                expected_row_total = excluded.expected_row_total,
                status = excluded.status,
                checked_at = excluded.checked_at
        `).run(
            date,
            fileEntryCount,
            ingestResult.cardsScanned,
            ingestResult.recordErrors,
            ingestResult.newSalesAdded + ingestResult.dupesSkipped,
            ingestResult.cardsScanned >= fileEntryCount ? 'complete' : 'partial',
            Date.now()
        );
    } catch (e) {
        vLog('AUDIT_ERR', `Failed to record import_audit row: ${e.message}`);
    }
}

/**
 * The direct answer to "audit how many rows we have vs. how many were
 * actually imported, and make sure they match": independently re-counts
 * today's archived file and compares against what the last ingest run for
 * TODAY recorded.
 *
 * BUGFIX (found via live testing): this used to also compare live
 * manapool_sales rows WHERE source_date = today against an expected total,
 * flagging "rows went missing" whenever that came up short. That
 * comparison was simply wrong: ManaPool's recent_sales window overlaps
 * across days, so a sale first recorded yesterday keeps yesterday's
 * source_date forever (ON CONFLICT DO NOTHING never touches it) even
 * though today's file legitimately contains it again — that's dedup
 * working correctly, not data loss, and it triggered a full false-alarm
 * re-ingest on every single audit cycle. Real data loss (e.g. an unrelated
 * rollback wiping rows) is now detected the correct way: total
 * manapool_sales rows should only ever grow or hold steady over time, so a
 * meaningful DROP below the highest total ever recorded is the actual
 * signal, tracked via a simple high-water-mark in sync_state.
 */
async function auditManapoolCompleteness() {
    const today = todayStamp();
    const singlesPath = path.join(BACKUP_MANAPOOL_DIR, today, 'singles.json');
    if (!fsSync.existsSync(singlesPath)) {
        stats.manapoolIntegrityStatus = 'No archive for today yet';
        return { triggeredReimport: false };
    }

    vLog('AUDIT', `Auditing ManaPool archive completeness for ${today}...`);
    const countResult = await countManapoolEntries(singlesPath);
    stats.manapoolFileEntries = countResult.count;

    if (!countResult.cleanEnd) {
        stats.manapoolIntegrityStatus = `CORRUPT/TRUNCATED (${countResult.error || 'did not end cleanly'})`;
        auditLog('CRITICAL', 'MANAPOOL_AUDIT_CORRUPT', `Local archive for ${today} is corrupt/truncated (${countResult.error}). Deleting; a fresh download will be attempted on the next sync cycle.`);
        try { await fs.unlink(singlesPath); } catch (e) { /* noop */ }
        return { triggeredReimport: true };
    }

    const row = db.prepare('SELECT * FROM import_audit WHERE date = ? AND source = ?').get(today, 'manapool');
    stats.manapoolImportedEntries = row ? row.imported_count : 0;

    const totalLiveRows = db.prepare('SELECT COUNT(*) AS cnt FROM manapool_sales').get().cnt;
    const highWaterMark = parseInt(getSyncState('manapool_total_high_water_mark') || '0', 10);
    if (totalLiveRows > highWaterMark) setSyncState('manapool_total_high_water_mark', String(totalLiveRows));

    // A drop of more than 1% below the highest total ever recorded is real
    // data loss, not normal day-to-day rolling-window churn.
    const droppedBelowHighWaterMark = highWaterMark > 0 && totalLiveRows < highWaterMark * 0.99;
    const neverImported = !row;
    const scanMismatch = row && row.file_entry_count && row.file_entry_count !== countResult.count;

    if (!neverImported && !scanMismatch && !droppedBelowHighWaterMark) {
        stats.manapoolIntegrityStatus = 'OK';
        return { triggeredReimport: false };
    }

    const reason = neverImported ? 'no prior import recorded for today'
        : scanMismatch ? `file entry count changed since last check (${row.file_entry_count} -> ${countResult.count})`
        : `total sales rows (${totalLiveRows}) dropped notably below the historical high of ${highWaterMark} — likely lost to an unrelated rollback`;

    auditLog('ERROR', 'MANAPOOL_AUDIT_MISMATCH', `ManaPool data needs re-ingest: ${reason}. Re-ingesting from the existing local archive (no re-download needed).`);
    stats.manapoolIntegrityStatus = `Re-ingesting (${reason})`;
    try {
        const result = await ingestManapoolFile(singlesPath, today);
        recordManapoolImportAudit(today, countResult.count, result);
        stats.manapoolIntegrityStatus = 'OK (re-ingested)';
    } catch (e) {
        stats.manapoolIntegrityStatus = `Re-ingest FAILED: ${e.message}`;
        auditLog('ERROR', 'MANAPOOL_REIMPORT_ERR', `Re-ingest attempt failed: ${e.message}`);
    }
    return { triggeredReimport: true };
}

async function runManapoolSync(force = false) {
    try {
        const today = todayStamp();
        const mpDir = path.join(BACKUP_MANAPOOL_DIR, today);
        await fs.mkdir(mpDir, { recursive: true });
        const singlesDest = path.join(mpDir, 'singles.json');

        const forceRedownloadFlag = getSyncState('manapool_force_redownload') === today;
        let needDownload = force || forceRedownloadFlag || !fsSync.existsSync(singlesDest);
        // A file that exists but is suspiciously small is treated as incomplete.
        if (!needDownload && fsSync.statSync(singlesDest).size < 1024 * 1024) needDownload = true;

        if (needDownload) {
            vLog('STAGE1_MANAPOOL', 'Initialize ManaPool GZ Download & Decompression (atomic)');
            stats.manapoolState = 'Downloading'; updateUI();
            const dl = await downloadManapoolArchive(singlesDest);
            addHistory('ManaPool Archive', formatBytes(dl.bytes));
            vLog('MANAPOOL_DL_SUCCESS', `Archived original-format catalog to ${path.relative(ROOT_DIR, singlesDest)} (${formatBytes(fsSync.statSync(singlesDest).size)}).`);
            setSyncState('manapool_force_redownload', '');
        } else {
            vLog('MANAPOOL_CACHE', `Existing archive for ${today} looks present and non-trivial in size; skipping re-download.`);
        }

        vLog('STAGE2_MANAPOOL', 'Stream-Parse & Snapshot-Guarded Sales Ingestion');
        stats.manapoolState = 'Parsing & Ingesting'; updateUI();

        const result = await ingestManapoolFile(singlesDest, today);
        const countResult = await countManapoolEntries(singlesDest);
        recordManapoolImportAudit(today, countResult.count, result);
        stats.manapoolFileEntries = countResult.count;
        stats.manapoolImportedEntries = result.cardsScanned;
        stats.manapoolIntegrityStatus = countResult.cleanEnd && result.cardsScanned >= countResult.count ? 'OK' : 'Needs re-check (will self-heal next audit)';

        setSyncState('manapool_last_date', today);
        setSyncState('manapool_last_sync', String(Date.now()));
        stats.manapoolState = `Idle (+${result.newSalesAdded} today)`;
        stats.lastManapoolSyncAt = Date.now();
        updateUI();
        auditLog('INFO', 'MANAPOOL_SUCCESS', `ManaPool sync complete for ${today}: ${result.cardsScanned} scanned, ${result.newSalesAdded} new, ${result.dupesSkipped} dupes culled, ${result.recordErrors} malformed skipped.`);
        runSelfAudit().catch((e) => vLog('AUDIT_ERR', e.message));
    } catch (err) {
        transfers.end('manapool');
        stats.manapoolState = 'Error (will retry)'; updateUI();
        auditLog('ERROR', 'MANAPOOL_ERR', `Worker exception: ${err.message}`);
        throw err;
    }
}

// ============================================================================
// SECTION 12: SCRYFALL BULK DATA + RULINGS + TAGGER (oracle_tags/art_tags)
// ============================================================================
// BUGFIX (found via live testing): Scryfall bulk-data listing entries do NOT
// have a `download_uri` field — the real field is `jsonl_download_uri`, and
// critically, every bulk file is GZIP-COMPRESSED NEWLINE-DELIMITED JSON
// (JSONL), not a plain JSON array as originally assumed. `downloadAtomic`
// was calling `fetch(undefined)` (hence "Failed to parse URL from
// undefined") and, had the URL been right, would still have handed a
// JSON-array parser a `.jsonl.gz` file it can't read. Fixed with the
// dedicated gzip+JSONL streaming helper in Section 1B.
//
// ALSO FIXED: Tagger tag data does NOT come from an unofficial GraphQL
// endpoint (confirmed to no longer exist / never reliably did) — it is
// published as two OFFICIAL bulk-data types, `oracle_tags` and `art_tags`,
// each a JSONL stream of Tag Objects with a `taggings` array linking the
// tag to cards via `oracle_id` (oracle_tags) or `illustration_id`
// (art_tags). That's what's implemented here; the old GraphQL-guessing
// code has been removed entirely.
//
// STRUCTURE: all four bulk types followed an identical nine-step recipe
// (check listing -> compare updated_at -> skip or download with progress ->
// record history -> snapshot-guarded ingest -> record updated_at -> set
// status -> audit-log -> swallow errors into a status field). That recipe
// now lives once in syncScryfallBulk(); each type below declares only what
// is genuinely different about it, which is its ingest step and its labels.
async function getScryfallBulkObjectInfo(type) {
    const res = await fetch(SCRYFALL_BULK_LIST_API);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching bulk-data listing`);
    const json = await res.json();
    const entry = Array.isArray(json.data) ? json.data.find((d) => d.type === type) : null;
    if (!entry) throw new Error(`No bulk-data entry found for type "${type}"`);
    if (!entry.jsonl_download_uri) throw new Error(`Bulk-data entry "${type}" has no jsonl_download_uri`);
    return entry;
}

/**
 * Runs one bulk-data type end to end. Returns true if it actually ingested,
 * false if it was already up to date. Never throws: a failure is logged and
 * reflected in the job's status field, because one bulk type failing must
 * not prevent the others from running.
 */
async function syncScryfallBulk(job, force = false) {
    const setState = (value) => { if (job.statusField) { stats[job.statusField] = value; updateUI(); } };

    try {
        setState('Checking');
        const info = await retryAsync(() => getScryfallBulkObjectInfo(job.type), {
            label: `${job.type} listing`,
            onRetry: (msg) => vLog('RETRY', msg),
        });

        if (!force && getSyncState(job.stateKey) === info.updated_at) {
            setState('Up to Date');
            if (job.upToDateLog) vLog('SCRYFALL', job.upToDateLog);
            return false;
        }

        setState('Downloading');
        const dir = path.join(BACKUP_SCRYFALL_DIR, todayStamp());
        await fs.mkdir(dir, { recursive: true });
        const gzPath = path.join(dir, job.fileName);

        const dl = await transfers.run(job.type, job.label, (onProgress) =>
            retryAsync(() => downloadAtomic(info.jsonl_download_uri, gzPath, { timeoutMs: DEFAULT_OP_TIMEOUT_MS, onProgress }), {
                label: `${job.type} download`,
                onRetry: (msg) => vLog('RETRY', msg),
            }));

        addHistory(job.label, formatBytes(dl.bytes));
        vLog('SCRYFALL_DL_SUCCESS', `Downloaded and verified ${formatBytes(dl.bytes)} -> ${path.relative(ROOT_DIR, gzPath)}.`);

        if (job.writeSha) {
            const sha = await fileSha256(gzPath);
            await fs.writeFile(gzPath + '.sha256', sha + '\n');
        }

        setState('Ingesting');
        await withSnapshotGuard(job.guardTag, () => job.ingest(gzPath));

        setSyncState(job.stateKey, info.updated_at);
        if (job.lastSyncStateKey) setSyncState(job.lastSyncStateKey, String(Date.now()));
        if (job.lastSyncStatsField) stats[job.lastSyncStatsField] = Date.now();
        setState('Idle (Synced)');
        auditLog('INFO', `${job.auditTag}_SUCCESS`, `${job.label} sync completed successfully.`);
        return true;
    } catch (err) {
        transfers.end(job.type);
        setState('Error (will retry)');
        auditLog('ERROR', `${job.auditTag}_ERR`, `${job.label} sync failure: ${err.message}`);
        return false;
    }
}

/**
 * `default_cards`: one object per unique printing in its primary language —
 * Scryfall's recommended general-purpose file, covering effectively every
 * field the API exposes (colors, legalities, oracle_id for rulings/tags
 * joins, prices, images, the works).
 */
const SCRYFALL_CARDS_JOB = {
    type: 'default_cards',
    label: 'Scryfall Bulk (default_cards)',
    fileName: 'default-cards.jsonl.gz',
    stateKey: 'scryfall_bulk_updated_at',
    lastSyncStateKey: 'scryfall_bulk_last_sync',
    lastSyncStatsField: 'lastScryfallSyncAt',
    statusField: 'scryfallState',
    guardTag: 'scryfall_bulk_ingest',
    auditTag: 'SCRYFALL',
    writeSha: true,
    upToDateLog: 'Bulk data unchanged since last sync. Skipping download.',
    ingest: async (gzPath) => {
        const syncId = `scryfall_${Date.now()}`;
        let skipped = 0;
        // Queued items are { row, tags } pairs: the row is bound to the
        // statement, and the tags are written in the SAME transaction right
        // after it, so a rollback can never leave tags orphaned from the card
        // they describe.
        const writer = new BatchWriter(db, UPSERT_FROM_SCRYFALL_SQL, {
            size: SCRYFALL_BATCH_SIZE,
            params: (item) => item.row,
            onRowWritten: (item) => { if (item.tags.length > 0) upsertCardTags(item.row.scryfall_id, item.tags, 'metadata'); },
        });

        const result = await streamJsonlGz(gzPath, (card) => {
            if (!card || !card.id || !UUID_RE.test(card.id)) { skipped++; return; }
            if (writer.push({ row: mapScryfallCardToRow(card, syncId), tags: deriveMetadataTags(card) })) updateCounts();
        }, { onRecordError: (err) => vLog('JSONL_RECORD_ERR', `Record callback failed for default-cards: ${err.message}`) });

        writer.flush();
        updateCounts();
        vLog('SCRYFALL', `Bulk ingest complete. Processed ${result.processed}, skipped ${skipped}, malformed lines ${result.malformed}, record errors ${result.callbackErrors}.`);
    },
};

const SCRYFALL_RULINGS_JOB = {
    type: 'rulings',
    label: 'Scryfall Rulings',
    fileName: 'rulings.jsonl.gz',
    stateKey: 'scryfall_rulings_updated_at',
    statusField: 'rulingsState',
    guardTag: 'rulings_ingest',
    auditTag: 'RULINGS',
    ingest: async (gzPath) => {
        const writer = new BatchWriter(db, `
            INSERT INTO rulings (id, oracle_id, scryfall_id, published_at, source, comment)
            VALUES (@id, @oracle_id, @scryfall_id, @published_at, @source, @comment)
            ON CONFLICT(id) DO NOTHING
        `, { size: SCRYFALL_BATCH_SIZE });

        const result = await streamJsonlGz(gzPath, (ruling) => {
            if (!ruling || !ruling.oracle_id) return;
            const comment = typeof ruling.comment === 'string' ? ruling.comment.substring(0, 4000) : '';
            writer.push({
                id: crypto.createHash('md5').update(`${ruling.oracle_id}-${ruling.published_at}-${comment}`).digest('hex'),
                oracle_id: ruling.oracle_id,
                scryfall_id: null,
                published_at: ruling.published_at || null,
                source: ruling.source || null,
                comment: comment || null,
            });
        });

        writer.flush();
        vLog('RULINGS', `Ingest complete. Processed ${result.processed}, malformed ${result.malformed}.`);
    },
};

/**
 * REAL Tagger data (confirmed official bulk types `oracle_tags`/`art_tags`
 * — see Section 15 for how `tag:`/`otag:`/`art:` search syntax joins
 * against these tables at query time). Each sync fully REPLACES the
 * corresponding table, since the bulk file is itself a complete snapshot
 * rather than a delta. That wholesale DELETE is exactly why these run under
 * withSnapshotGuard: a mid-ingest failure would otherwise leave the table
 * empty rather than stale, and stale beats empty.
 *
 * Both types are the same shape with one field's name changed, so they are
 * built by one factory rather than written out twice.
 */
function tagSyncJob({ type, label, fileName, table, linkColumn, stateKey, statusField, auditTag }) {
    return {
        type,
        label,
        fileName,
        stateKey,
        statusField,
        guardTag: `${type}_ingest`,
        auditTag,
        ingest: async (gzPath) => {
            db.exec(`DELETE FROM ${table}`);
            const writer = new BatchWriter(db, `
                INSERT INTO ${table} (tag_id, slug, label, ${linkColumn}) VALUES (@tag_id, @slug, @label, @link)
                ON CONFLICT(tag_id, ${linkColumn}) DO NOTHING
            `, { size: TAG_BATCH_SIZE });

            const result = await streamJsonlGz(gzPath, (tagObj) => {
                if (!tagObj || !Array.isArray(tagObj.taggings)) return;
                for (const tagging of tagObj.taggings) {
                    if (!tagging || !tagging[linkColumn]) continue;
                    writer.push({ tag_id: tagObj.id, slug: tagObj.slug, label: tagObj.label, link: tagging[linkColumn] });
                }
            });

            writer.flush();
            vLog('TAGS', `${label} ingest complete. ${result.processed} tag objects processed, ${result.malformed} malformed lines.`);
        },
    };
}

const SCRYFALL_ORACLE_TAGS_JOB = tagSyncJob({
    type: 'oracle_tags',
    label: 'Scryfall Oracle Tags',
    fileName: 'oracle-tags.jsonl.gz',
    table: 'oracle_tags',
    linkColumn: 'oracle_id',
    stateKey: 'scryfall_oracle_tags_updated_at',
    statusField: 'tagsState',
    auditTag: 'ORACLE_TAGS',
});

// No status field: art tags are the one sync with no dedicated TUI row.
const SCRYFALL_ART_TAGS_JOB = tagSyncJob({
    type: 'art_tags',
    label: 'Scryfall Art Tags',
    fileName: 'art-tags.jsonl.gz',
    table: 'illustration_tags',
    linkColumn: 'illustration_id',
    stateKey: 'scryfall_art_tags_updated_at',
    statusField: null,
    auditTag: 'ART_TAGS',
});

// Ordered: cards first (rulings and tags join against data it provides).
const SCRYFALL_BULK_JOBS = [SCRYFALL_CARDS_JOB, SCRYFALL_RULINGS_JOB, SCRYFALL_ORACLE_TAGS_JOB, SCRYFALL_ART_TAGS_JOB];

/**
 * Runs every bulk type in order. Each is independently up-to-date-checked,
 * so an unchanged cards file does NOT skip the rulings/tags syncs — that
 * was true before and is load-bearing: the four files are published on
 * independent schedules.
 */
async function runScryfallBulkSync(force = false) {
    vLog('STAGE1_SCRYFALL', 'Checking Scryfall bulk-data listing (default_cards, rulings, oracle_tags, art_tags)');
    for (const job of SCRYFALL_BULK_JOBS) await syncScryfallBulk(job, force);
    runSelfAudit().catch((e) => vLog('AUDIT_ERR', e.message));
}

// ============================================================================
// SECTION 13: LAZY SCRYFALL ENRICHMENT + PERMANENT LOW-RATE TRICKLE WORKER
// ============================================================================
async function fetchSingleCardFromScryfall(scryfallId) {
    const release = await scryfallApiLimiter.acquire();
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        let res;
        try {
            res = await fetch(`${SCRYFALL_CARD_API}/${scryfallId}`, {
                signal: controller.signal,
                headers: { 'User-Agent': 'MTGOracleDaemon/4.0 (self-hosted)', 'Accept': 'application/json' },
            });
        } finally { clearTimeout(timeout); }

        if (res.status === 429) {
            const retryAfter = parseInt(res.headers.get('retry-after') || '2', 10);
            await sleep(Math.min(30000, Math.max(1000, retryAfter * 1000)));
            throw new Error('Rate limited by Scryfall (429) — will retry on a later trickle cycle');
        }
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching card ${scryfallId}`);
        return await res.json();
    } finally {
        release();
    }
}

async function enrichCardById(scryfallId) {
    try {
        const card = await fetchSingleCardFromScryfall(scryfallId);
        if (!card) {
            // Genuinely doesn't exist on Scryfall (rare — e.g. some
            // MTGJSON-only entries). Mark as "checked" with a sentinel so
            // the trickle worker doesn't retry it forever.
            await withWriteLock(async () => {
                try { db.prepare('UPDATE cards SET scryfall_synced_at = ? WHERE scryfall_id = ?').run(-1, scryfallId); }
                catch (e) { vLog('ENRICH_ERR', `Failed to mark ${scryfallId} as checked-absent: ${e.message}`); }
            });
            return false;
        }

        const row = mapScryfallCardToRow(card, 'enrichment');
        const tags = deriveMetadataTags(card);
        await withWriteLock(async () => {
            db.prepare(UPSERT_FROM_SCRYFALL_SQL).run(row);
            if (tags.length > 0) upsertCardTags(row.scryfall_id, tags, 'metadata');
        });
        stats.cardsEnrichedThisSession++;
        updateCounts();
        return true;
    } catch (err) {
        vLog('ENRICH_ERR', `Failed to enrich ${scryfallId}: ${err.message}`);
        return false;
    }
}

/**
 * Permanent, deliberately slow background sweep that closes the gap between
 * "this card exists" and "we have full Scryfall data for it". Kept as its
 * own loop rather than folded into runForever(): its cadence is driven by a
 * force flag and an idle backoff rather than a fixed interval, which is a
 * genuinely different shape from the other workers (ponytail rung 1 — a
 * shared abstraction that needed three special cases would be worse than
 * two loops).
 */
async function runEnrichmentTrickleWorker() {
    vLog('ENRICH_WORKER', `Scryfall enrichment trickle worker initialized (permanent, low-rate background job; ~1 card / ${ENRICHMENT_TRICKLE_INTERVAL_MS}ms when there's a backlog).`);
    let idleCycles = 0;

    while (!shuttingDown) {
        try {
            if (!db) { await sleep(5000); continue; }

            if (enrichmentForceFlag.force) enrichmentForceFlag.force = false;
            else await sleep(ENRICHMENT_TRICKLE_INTERVAL_MS);
            if (shuttingDown) break;

            let candidate = null;
            try { candidate = db.prepare('SELECT scryfall_id FROM cards WHERE scryfall_synced_at IS NULL LIMIT 1').get(); }
            catch (e) { vLog('ENRICH_WORKER_ERR', `Could not query for enrichment candidates: ${e.message}`); }

            if (!candidate) {
                idleCycles++;
                stats.enrichmentState = 'Fully caught up';
                // Back off further the longer there has been nothing to do,
                // capped at 5 minutes so a newly-imported backlog is still
                // picked up promptly.
                await sleep(Math.min(5 * 60 * 1000, ENRICH_IDLE_STEP_MS * idleCycles));
                continue;
            }

            idleCycles = 0;
            stats.enrichmentState = `Enriching ${candidate.scryfall_id.substring(0, 8)}...`;
            updateUI();
            await enrichCardById(candidate.scryfall_id);
        } catch (err) {
            vLog('ENRICH_WORKER_ERR', `Trickle worker iteration failed (continuing indefinitely): ${err.message}`);
            await sleep(5000);
        }
    }
}

/** Nudges the trickle worker to wake immediately if this card has no real
 * Scryfall data yet (used opportunistically on cache-miss image requests).
 * The worker always queries for any NULL row, so simply waking it is enough
 * — there is no separate queue to maintain. */
function queueForEnrichmentIfMissing(scryfallId) {
    if (!db) return;
    try {
        const row = db.prepare('SELECT scryfall_synced_at FROM cards WHERE scryfall_id = ?').get(scryfallId);
        if (row && row.scryfall_synced_at == null) enrichmentForceFlag.force = true;
    } catch (e) { /* non-critical */ }
}

// ============================================================================
// SECTION 14: IMAGE CACHE PROXY (rate-limited, integrity-checked, atomic)
// ============================================================================
const IMAGE_TYPES = ['small', 'normal', 'large', 'png', 'art_crop', 'border_crop'];
const IMAGE_TYPE_SET = new Set(IMAGE_TYPES);
const DFC_LAYOUTS = new Set(['transform', 'modal_dfc', 'double_faced_token', 'reversible_card']);
function isDoubleFacedLayout(layout) { return DFC_LAYOUTS.has(layout); }

/**
 * Single shared "generic card back" asset, served for the `face=back`
 * request on any card whose layout isn't genuinely double-faced — a
 * non-double-faced card's "back" is always the same generic image by
 * definition, so there's never a per-card network fetch for this.
 *
 * Two layers, tried in order by genericCardBackAssetPath():
 *  1. GENERIC_CARD_BACK_PHOTO_PATH — a REAL photo of the standard Magic
 *     card back, downloaded once (see ensureGenericCardBackPhoto()) from
 *     one of a short list of known-good direct image URLs. This is the one
 *     actually used in normal operation.
 *  2. GENERIC_CARD_BACK_SVG_PATH — a hand-drawn placeholder, generated
 *     locally with no network dependency at all. Pure last-resort fallback
 *     for the (rare, and self-healing on next boot) case where none of the
 *     photo URLs could be reached.
 *
 * CORRECTION (read this if touching this code again): an earlier version
 * of this tried to build a URL from a card's `card_back_id`
 * (0aeebaf5-8c7d-4636-9e82-8c27447861f7) using the same
 * SCRYFALL_IMG_BASE/type/face/d1/d2/id.jpg path used for real card images.
 * That does NOT work — card_back_id identifies the *design*, not a
 * fetchable image on Scryfall's per-card image CDN, so every request 404'd
 * and it silently fell back to the SVG forever. GENERIC_CARD_BACK_PHOTO_URLS
 * below lists actual direct image URLs instead (Scryfall's own documented
 * "no back face" fallback asset, then a known real photo mirror as backup),
 * tried in order until one downloads successfully.
 */
const GENERIC_CARD_BACK_PHOTO_URLS = [
    ...(process.env.MTG_CARD_BACK_PHOTO_URL ? [process.env.MTG_CARD_BACK_PHOTO_URL] : []), // manual override — set this env var to a known-working direct image URL if the defaults below ever stop working
    'https://cards.scryfall.io/back.png', // Scryfall's own documented fallback asset for cards with no back face
    'https://gamepedia.cursecdn.com/mtgsalvation_gamepedia/f/f8/Magic_card_back.jpg', // known-good mirror of the same art, used as backup in case the above ever moves/404s
];
const GENERIC_CARD_BACK_SVG_PATH = path.join(IMG_CACHE_DIR, '_generic_card_back.svg');
const GENERIC_CARD_BACK_PHOTO_PATH = path.join(IMG_CACHE_DIR, '_generic_card_back_photo.jpg');
let genericCardBackPhotoReady = false;

const GENERIC_CARD_BACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680" viewBox="0 0 488 680">
        <rect width="488" height="680" rx="24" fill="#1a1a2e"/>
        <rect x="14" y="14" width="460" height="652" rx="18" fill="#0f0f1a" stroke="#c9a86a" stroke-width="4"/>
        <circle cx="244" cy="340" r="150" fill="none" stroke="#c9a86a" stroke-width="6"/>
        <circle cx="244" cy="340" r="110" fill="none" stroke="#c9a86a" stroke-width="3"/>
        <text x="244" y="354" font-family="Georgia, serif" font-size="44" fill="#c9a86a" text-anchor="middle" font-weight="bold">MTG</text>
        <text x="244" y="640" font-family="Georgia, serif" font-size="15" fill="#6a6a7a" text-anchor="middle">No back face — single-faced card</text>
    </svg>`;

function ensureGenericCardBack() {
    if (fsSync.existsSync(GENERIC_CARD_BACK_SVG_PATH)) return;
    try { fsSync.writeFileSync(GENERIC_CARD_BACK_SVG_PATH, GENERIC_CARD_BACK_SVG); }
    catch (e) { vLog('CACHE_ERR', `Failed to write generic card back SVG fallback: ${e.message}`); }
}

/**
 * Downloads the real generic card-back photo exactly once and caches it to
 * disk. Tries each URL in GENERIC_CARD_BACK_PHOTO_URLS in turn (one fetch
 * attempt each, short timeout) rather than betting everything on a single
 * URL — direct image links like these do occasionally move, and this way a
 * single dead link doesn't strand every single-faced card on the SVG
 * fallback. Safe to call repeatedly: short-circuits instantly once the file
 * exists. NEVER awaited by boot (see start(), which fires this and moves
 * on) — strictly best-effort, and failure just means the SVG fallback
 * keeps being served until the next boot retries.
 */
async function ensureGenericCardBackPhoto() {
    if (fsSync.existsSync(GENERIC_CARD_BACK_PHOTO_PATH) && fsSync.statSync(GENERIC_CARD_BACK_PHOTO_PATH).size > 0) {
        genericCardBackPhotoReady = true;
        return true;
    }

    const errors = [];
    for (const url of GENERIC_CARD_BACK_PHOTO_URLS) {
        const tmpFile = GENERIC_CARD_BACK_PHOTO_PATH + '.part';
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 20000);
            let res;
            try { res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'MTG-Oracle-Daemon/4.0' } }); }
            finally { clearTimeout(timeout); }

            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            await pipeline(Readable.fromWeb(res.body), fsSync.createWriteStream(tmpFile));
            if ((await fs.stat(tmpFile)).size === 0) throw new Error('downloaded file was empty');
            await fs.rename(tmpFile, GENERIC_CARD_BACK_PHOTO_PATH);

            genericCardBackPhotoReady = true;
            vLog('CACHE', `Generic card back photo cached from ${url} — single-faced cards will now show the real card back on flip instead of the SVG placeholder.`);
            return true;
        } catch (e) {
            await fs.unlink(tmpFile).catch(() => {}); // never leave a stray .part behind, whichever step failed
            errors.push(`${url} (${e.message})`);
        }
    }

    genericCardBackPhotoReady = false;
    vLog('CACHE_ERR', `Could not download the real generic card back photo from any candidate URL — ${errors.join('; ')}. Falling back to the SVG placeholder for now — will retry on next boot.`);
    return false;
}

/** Whichever generic back asset is actually available right now — real photo
 *  if it downloaded, SVG otherwise. Callers should call ensureGenericCardBack()
 *  first so the SVG fallback is guaranteed to exist. */
function genericCardBackAssetPath() {
    return genericCardBackPhotoReady ? GENERIC_CARD_BACK_PHOTO_PATH : GENERIC_CARD_BACK_SVG_PATH;
}

/**
 * Records a real "someone actually looked at this" event for one cached
 * image, driving usage-weighted eviction (see auditImageCacheBudget).
 * Deliberately called ONLY from the code path that serves an image to a
 * live request — never from background preloading (queueImagePreload),
 * since a speculatively-preloaded-but-never-viewed image should stay at
 * hit_count 0 and be first in line for culling, not get artificially
 * boosted just because the daemon fetched it opportunistically. Fire-and-
 * forget from callers (never awaited) so a counter update can never add
 * latency to an image response.
 */
async function recordImageHit(scryfallId, type, face) {
    if (!db) return;
    try {
        await withWriteLock(async () => {
            db.prepare(`
                UPDATE image_cache SET hit_count = hit_count + 1, last_hit_at = ?
                WHERE scryfall_id = ? AND type = ? AND face = ?
            `).run(Date.now(), scryfallId, type, face);
        });
    } catch (e) {
        vLog('CACHE_ERR', `Failed to record image hit for ${scryfallId}/${type}/${face}: ${e.message}`);
    }
}

const UPSERT_IMAGE_CACHE_SQL = `
    INSERT INTO image_cache (scryfall_id, type, face, rel_path, bytes, sha256, cached_at, hit_count, last_hit_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)
    ON CONFLICT(scryfall_id, type, face) DO UPDATE SET
        rel_path = excluded.rel_path, bytes = excluded.bytes, sha256 = excluded.sha256, cached_at = excluded.cached_at
        -- hit_count/last_hit_at deliberately NOT touched here: a re-fetch
        -- (e.g. after eviction or a stale-file repair) is not a new image, and
        -- resetting its popularity to 0 would make it look artificially "least
        -- used" and an immediate re-eviction target on the very next audit.
`;

async function fetchAndCacheImage(id, type, face = 'front', priority = 'urgent') {
    const relPath = `${id}_${type}_${face}.jpg`;
    const fullPath = path.join(IMG_CACHE_DIR, relPath);
    const dlKey = `img_${id}_${type}_${face}`;
    const dlName = `Img: ${id.substring(0, 8)} (${type}/${face})`;

    const release = await imageLimiter.acquire(priority);
    try {
        const url = `${SCRYFALL_IMG_BASE}/${type}/${face}/${id.charAt(0)}/${id.charAt(1)}/${id}.jpg`;

        return await transfers.run(dlKey, dlName, async (onProgress) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30000);
            let imgRes;
            try { imgRes = await fetch(url, { signal: controller.signal }); }
            finally { clearTimeout(timeout); }

            if (!imgRes.ok) {
                // A missing 'back' face is completely normal for single-faced
                // cards being opportunistically preloaded — only log loudly for
                // urgent (actually-requested) misses.
                if (priority === 'urgent') vLog('CACHE_ERR', `Scryfall returned HTTP ${imgRes.status} for ${url}`);
                return { ok: false, status: imgRes.status === 404 ? 404 : 502 };
            }

            const totalHeader = imgRes.headers.get('content-length');
            const totalBytes = totalHeader ? parseInt(totalHeader, 10) : 0;
            let downloadedBytes = 0;
            const hash = crypto.createHash('sha256');

            const progressTee = new PassThrough();
            progressTee.on('data', (chunk) => {
                hash.update(chunk);
                downloadedBytes += chunk.length;
                onProgress(downloadedBytes, totalBytes);
            });

            const tmpFile = fullPath + '.part';
            try {
                await pipeline(Readable.fromWeb(imgRes.body), progressTee, fsSync.createWriteStream(tmpFile));
                if (totalBytes > 0 && downloadedBytes !== totalBytes) throw new Error(`Image download size mismatch (expected ${totalBytes}, got ${downloadedBytes})`);
                await fs.rename(tmpFile, fullPath);
            } catch (dlErr) {
                await fs.unlink(tmpFile).catch(() => {});
                throw dlErr;
            }

            const sha256 = hash.digest('hex');
            await withWriteLock(async () => {
                db.prepare(UPSERT_IMAGE_CACHE_SQL).run(id, type, face, relPath, downloadedBytes, sha256, Date.now());
            });

            addHistory(`Scryfall Img (${id.substring(0, 6)}.../${face})`, formatBytes(downloadedBytes));
            vLog('CACHE_SUCCESS', `Cached image ${relPath} (${formatBytes(downloadedBytes)}, sha256=${sha256.substring(0, 12)}...)`);
            updateCounts();
            return { ok: true, path: fullPath };
        }, { liveRedraw: true });
    } catch (err) {
        vLog('CACHE_ERR', `Failed to fetch/cache image ${id}/${type}/${face}: ${err.message}`);
        return { ok: false, status: 500, error: err.message };
    } finally {
        release();
    }
}

/**
 * Fired-and-forgotten after ANY image touch (hit or miss) on a card: fills
 * in every other size for the front face, and — if the card is genuinely
 * double-faced (layout check, not a guess) — every size for the back face
 * too, all at 'background' priority so they can never delay a real request.
 * Each combination is checked against image_cache first so repeat touches
 * of the same card are nearly free (a handful of cheap SELECTs, no network).
 */
async function queueImagePreload(scryfallId) {
    try {
        if (!db) return;
        const card = db.prepare('SELECT layout FROM cards WHERE scryfall_id = ?').get(scryfallId);
        const faces = isDoubleFacedLayout(card && card.layout) ? ['front', 'back'] : ['front'];
        const already = new Set(
            db.prepare('SELECT type, face FROM image_cache WHERE scryfall_id = ?').all(scryfallId)
                .map((r) => `${r.type}:${r.face}`)
        );

        for (const face of faces) {
            for (const type of IMAGE_TYPES) {
                if (already.has(`${type}:${face}`)) continue;
                // Deliberately NOT awaited in sequence — each call queues itself
                // behind the shared rate limiter independently, so these trickle
                // out at the same polite pace as everything else hitting
                // Scryfall's image CDN, just always yielding to urgent requests.
                fetchAndCacheImage(scryfallId, type, face, 'background').catch(() => {});
            }
        }
    } catch (e) {
        vLog('CACHE_ERR', `Background image preload failed to queue for ${scryfallId}: ${e.message}`);
    }
}

// ============================================================================
// SECTION 15: SCRYFALL-SYNTAX SEARCH QUERY PARSER + SQL COMPILER
// ============================================================================
/**
 * A hand-rolled tokenizer + recursive-descent parser + SQL compiler for a
 * large, practical subset of Scryfall's search grammar, so a query pasted
 * straight from scryfall.com/search generally "just works" here too.
 *
 * COVERED: free text (bare words get FTS5 PREFIX matching per word for
 * narrow "fuzzy" behavior — liliana matches liliana's, never frederick —
 * short (<=3 char) words use exact-token matching instead, since e.g. a
 * "sol*" prefix would otherwise match "Soldier"; "quoted phrases" are exact;
 * consecutive bare words group into one phrase for both matching and
 * name-relevance ranking), !Name/!"Full Name" exact name match, c:/color:,
 * id:/identity: (letters, guild/shard/wedge names, `m` multicolor, `c`
 * colorless, all comparison operators with real superset/subset semantics),
 * t:/type:, o:/oracle:, ft:/flavor:, m:/mana: (real symbol-multiset
 * matching via a registered MANA_MATCH SQL function — "uu" matches any cost
 * containing at least two blue pips, "=" requires an exact symbol-for-
 * symbol match), mv:/cmc:, pow:/power:, tou:/toughness:, loy:/loyalty:
 * (all with full comparison operators), devotion: (pip-count per color),
 * produces: / indicator: (color-mask fields, same operator semantics as
 * color:), r:/rarity: (ordinal comparisons), s:/set:/e:/edition:,
 * cn:/number:, f:/format: and banned:/restricted: (via each card's
 * legalities JSON), is: (a broad set of flags — foil/nonfoil/fullart/
 * textless/promo/variation/reserved/hybrid/split/transform/flip/meld/
 * adventure/modal_dfc/dfc/mdfc/vanilla/spell/permanent/commander/paper/
 * arena/mtgo/digital/funny/extra/colorless/multicolor — falling back to
 * the card_tags table for anything not backed by a dedicated column),
 * a:/artist:, wm:/watermark:, border:, frame:, year:/date:, game:, lang:,
 * layout:, name:, tag:/otag: (checks card_tags AND real oracle_tags),
 * art: (checks real illustration_tags), oracleid:, negation with a leading
 * `-` on any term, boolean OR, implicit AND, parenthesized grouping, and
 * order:/direction:/unique: result modifiers — unique:cards collapses to
 * one row per oracle_id (most recent printing), unique:art collapses to one
 * row per illustration_id, unique:prints (the default here) shows
 * everything, all via a ROW_NUMBER() window rather than a lossy GROUP BY.
 * Default ordering (no explicit order:) is by NAME RELEVANCE when the query
 * has free text (exact name > starts-with > contains > everything else),
 * not plain alphabetical.
 *
 * NOT COVERED (documented honestly rather than silently mishandled):
 * regex oracle search (o:/pattern/), function: (would need a curated
 * functional-reprint mapping this project doesn't have), include:extras,
 * and a few very long-tail operators (cube:, in:, new:, prefer:). Anything
 * unrecognized degrades to a harmless 1=1 (i.e. it's ignored) rather than
 * breaking the whole query.
 *
 * STRUCTURE: the CLAUSE BUILDERS below are standalone pure functions —
 * (column, op, value) in, { sql, params } out — because each genuinely
 * stands alone and they are the part most likely to be reused elsewhere.
 * The tokenize -> parse -> compile PIPELINE is a class, because no one of
 * those steps can do the job alone, they must run in order, and the parser
 * carries real mutable state (cursor position, accumulated free-text terms)
 * that previously lived in closures inside one long function.
 */

// ----------------------------------------------------------------------------
// Clause builders: pure, independent, no parser knowledge.
// ----------------------------------------------------------------------------
const MATCH_ALL = { sql: '1=1', params: [] };
const MATCH_NONE = { sql: '0=1', params: [] };

function stripQuotes(s) {
    if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') return s.substring(1, s.length - 1);
    return s;
}

function numericFieldClause(colName, op, value) {
    const num = parseFloat(value);
    if (!Number.isFinite(num)) return MATCH_ALL;
    return { sql: `${colName} ${op === ':' ? '=' : op} ?`, params: [num] };
}

const RARITY_ORDER = { common: 1, uncommon: 2, rare: 3, special: 4, mythic: 5, bonus: 6 };
const RARITY_CASE_EXPR = `CASE rarity ${Object.entries(RARITY_ORDER).map(([k, n]) => `WHEN '${k}' THEN ${n}`).join(' ')} ELSE 0 END`;

function rarityFieldClause(op, value) {
    const v = value.toLowerCase();
    if (op === ':' || op === '=') return { sql: 'rarity = ?', params: [v] };
    if (op === '<>') return { sql: 'rarity != ?', params: [v] };
    const target = RARITY_ORDER[v];
    if (target === undefined) return { sql: 'rarity = ?', params: [v] };
    return { sql: `${RARITY_CASE_EXPR} ${op} ?`, params: [target] };
}

const COLOR_NAME_MAP = {
    azorius: 1 | 2, dimir: 2 | 4, rakdos: 4 | 8, gruul: 8 | 16, selesnya: 16 | 1,
    orzhov: 1 | 4, izzet: 2 | 8, golgari: 4 | 16, boros: 8 | 1, simic: 16 | 2,
    bant: 1 | 2 | 16, esper: 1 | 2 | 4, grixis: 2 | 4 | 8, jund: 4 | 8 | 16, naya: 8 | 16 | 1,
    abzan: 1 | 4 | 16, jeskai: 1 | 2 | 8, sultai: 2 | 4 | 16, mardu: 1 | 4 | 8, temur: 2 | 8 | 16,
    wubrg: 1 | 2 | 4 | 8 | 16,
    white: 1, blue: 2, black: 4, red: 8, green: 16,
};

function parseColorExpr(value) {
    const v = value.toLowerCase();
    if (COLOR_NAME_MAP[v] !== undefined) return COLOR_NAME_MAP[v];
    let mask = 0;
    for (const ch of v) { const bit = COLOR_BITS[ch.toUpperCase()]; if (bit) mask |= bit; }
    return mask;
}

/** SQLite has no POPCOUNT, so colour-count comparisons are spelled out. */
function popcountExpr(colName) {
    return `((${colName}&1)+((${colName}>>1)&1)+((${colName}>>2)&1)+((${colName}>>3)&1)+((${colName}>>4)&1))`;
}

function colorFieldClause(colName, op, value) {
    const v = value.toLowerCase();
    if (v === 'm' || v === 'multicolor' || v === 'multicolour') return { sql: `${popcountExpr(colName)} >= 2`, params: [] };
    if (v === 'c' || v === 'colorless') return { sql: `${colName} = 0`, params: [] };

    const mask = parseColorExpr(v);
    switch (op) {
        case ':': case '>=': return { sql: `(${colName} & ?) = ?`, params: [mask, mask] };
        case '=': return { sql: `${colName} = ?`, params: [mask] };
        case '<>': return { sql: `${colName} != ?`, params: [mask] };
        case '<=': return { sql: `(${colName} | ?) = ?`, params: [mask, mask] };
        case '>': return { sql: `(${colName} & ?) = ? AND ${colName} != ?`, params: [mask, mask, mask] };
        case '<': return { sql: `(${colName} | ?) = ? AND ${colName} != ?`, params: [mask, mask, mask] };
        default: return MATCH_ALL;
    }
}

/** devotion:u>=3 style — counts non-hybrid pip occurrences of one color in
 * the stored mana_cost string (e.g. "{2}{U}{U}" -> 2 U pips). Hybrid/Phyrexian
 * mana symbols ({U/B}, {U/P}) are NOT counted toward devotion here — a real
 * devotion count would need each symbol parsed individually rather than a
 * plain substring count; this is a documented simplification, not silent
 * wrong behavior. */
function devotionFieldClause(rawValue) {
    const m = String(rawValue).match(/^([wubrgc])\s*(:|>=|<=|!=|<>|=|>|<)?\s*(\d+)?$/i);
    if (!m) return MATCH_ALL;
    const symbol = `{${m[1].toUpperCase()}}`;
    const op = m[2] === '!=' ? '<>' : (m[2] || '>=');
    const num = m[3] !== undefined ? parseInt(m[3], 10) : 1;
    const countExpr = `((LENGTH(COALESCE(mana_cost,'')) - LENGTH(REPLACE(COALESCE(mana_cost,''), '${symbol}', ''))) / ${symbol.length})`;
    return { sql: `${countExpr} ${op === ':' ? '>=' : op} ?`, params: [num] };
}

const IS_FLAG_SQL_MAP = {
    foil: 'foil = 1', nonfoil: 'nonfoil = 1',
    fullart: 'full_art = 1', full: 'full_art = 1',
    textless: 'textless = 1', promo: 'promo = 1', variation: 'variation = 1',
    reserved: 'reserved = 1',
    hybrid: "mana_cost LIKE '%/%'",
    split: "layout = 'split'", transform: "layout = 'transform'", flip: "layout = 'flip'",
    meld: "layout = 'meld'", adventure: "layout = 'adventure'", modal_dfc: "layout = 'modal_dfc'",
    vanilla: "(oracle_text IS NULL OR oracle_text = '')",
    spell: "(type_line LIKE '%Instant%' OR type_line LIKE '%Sorcery%')",
    permanent: "(type_line NOT LIKE '%Instant%' AND type_line NOT LIKE '%Sorcery%')",
    commander: "(type_line LIKE '%Legendary%Creature%' OR oracle_text LIKE '%can be your commander%')",
    dfc: "layout IN ('transform','modal_dfc','double_faced_token','reversible_card')",
    mdfc: "layout = 'modal_dfc'",
    paper: "games LIKE '%paper%'",
    arena: "games LIKE '%arena%'",
    mtgo: "games LIKE '%mtgo%'",
    digital: "(games IS NOT NULL AND games NOT LIKE '%paper%')",
    funny: "set_type = 'funny'",
    extra: "layout IN ('token','emblem','art_series')",
    colorless: 'color_mask = 0',
    multicolor: `${popcountExpr('color_mask')} >= 2`,
};

function isFlagClause(value) {
    const v = value.toLowerCase();
    if (IS_FLAG_SQL_MAP[v]) return { sql: IS_FLAG_SQL_MAP[v], params: [] };
    // Unknown flags fall through to the metadata tag table rather than failing.
    return { sql: 'EXISTS (SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag = ?)', params: [v] };
}

function yearFieldClause(op, value) {
    const y = String(parseInt(value, 10)).padStart(4, '0');
    if (op === ':' || op === '=') return { sql: 'substr(released_at,1,4) = ?', params: [y] };
    if (op === '<>') return { sql: 'substr(released_at,1,4) != ?', params: [y] };
    return { sql: `released_at ${op} ?`, params: [(op === '>' || op === '>=') ? `${y}-12-31` : `${y}-01-01`] };
}

/** Column-scoped FTS5 match against the cards_fts index. */
function ftsClause(columns, ftsQuery) {
    return { sql: 'cards.rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)', params: [`${columns}: ${ftsQuery}`] };
}

/** Exact-phrase FTS match on a single column (o:/ft: style). */
function ftsPhraseClause(column, value) {
    return { sql: 'cards.rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)', params: [`${column}:"${value.replace(/"/g, '""')}"`] };
}

const LIKE_CONTAINS = (col) => (op, value) => ({ sql: `${col} LIKE ? COLLATE NOCASE`, params: [`%${value}%`] });
const EXACT_NOCASE = (col) => (op, value) => ({ sql: `${col} = ? COLLATE NOCASE`, params: [value] });
// `status` is an internal constant, never user input, so inlining it keeps
// the generated SQL identical to what this always produced.
const LEGALITY = (status) => (op, value) => ({ sql: `json_extract(legalities, '$.' || ?) = '${status}'`, params: [value.toLowerCase()] });

// field name -> (op, value) => { sql, params }. A table rather than a 40-case
// switch: adding an operator is one line, and the shared shapes above mean
// most entries are a single call.
const FIELD_CLAUSE_BUILDERS = {
    color: (op, value) => colorFieldClause('color_mask', op, value),
    identity: (op, value) => colorFieldClause('identity_mask', op, value),
    produces: (op, value) => colorFieldClause('produced_mana_mask', op, value),
    indicator: (op, value) => colorFieldClause('color_indicator_mask', op, value),
    type: LIKE_CONTAINS('type_line'),
    oracle: (op, value) => ftsPhraseClause('oracle_text', value),
    flavor: (op, value) => ftsPhraseClause('flavor_text', value),
    manacost: (op, value) => ({ sql: 'MANA_MATCH(mana_cost, ?, ?) = 1', params: [value, op === ':' ? '>=' : op] }),
    cmc: (op, value) => numericFieldClause('cmc', op, value),
    power: (op, value) => numericFieldClause('power_num', op, value),
    toughness: (op, value) => numericFieldClause('toughness_num', op, value),
    loyalty: (op, value) => numericFieldClause('loyalty_num', op, value),
    rarity: (op, value) => rarityFieldClause(op, value),
    set: EXACT_NOCASE('set_code'),
    number: EXACT_NOCASE('collector_number'),
    format: LEGALITY('legal'),
    banned: LEGALITY('banned'),
    restricted: LEGALITY('restricted'),
    is: (op, value) => isFlagClause(value),
    artist: LIKE_CONTAINS('artist'),
    watermark: EXACT_NOCASE('watermark'),
    border: EXACT_NOCASE('border_color'),
    frame: EXACT_NOCASE('frame'),
    year: (op, value) => yearFieldClause(op, value),
    game: LIKE_CONTAINS('games'),
    lang: EXACT_NOCASE('lang'),
    layout: EXACT_NOCASE('layout'),
    name: LIKE_CONTAINS('name'),
    devotion: (op, value) => devotionFieldClause(value),
    oracleid: (op, value) => ({ sql: 'oracle_id = ?', params: [value] }),
    // BUGFIX: real Tagger data lives in oracle_tags/illustration_tags
    // (Section 12), joined via cards.oracle_id / cards.illustration_id — NOT
    // in card_tags, which only holds metadata-derived tags (keywords, frame
    // effects, etc). Previously `tag:`/`otag:`/`art:` only ever checked
    // card_tags, so real Tagger tags were ingested successfully but never
    // reachable from search or the card detail API. Now checks both sources.
    tag: (op, value) => ({
        sql: `(EXISTS (SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag LIKE ?)
               OR EXISTS (SELECT 1 FROM oracle_tags WHERE oracle_id = cards.oracle_id AND slug LIKE ?)
               OR EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?))`,
        params: [`%${value}%`, `%${value}%`, `%${value}%`],
    }),
    arttag: (op, value) => ({
        sql: 'EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?)',
        params: [`%${value}%`],
    }),
};

const FIELD_ALIASES = {
    c: 'color', color: 'color',
    id: 'identity', identity: 'identity', ci: 'identity',
    t: 'type', type: 'type',
    o: 'oracle', oracle: 'oracle', fo: 'oracle',
    m: 'manacost', mana: 'manacost',
    mv: 'cmc', cmc: 'cmc', manavalue: 'cmc',
    pow: 'power', power: 'power',
    tou: 'toughness', toughness: 'toughness',
    loy: 'loyalty', loyalty: 'loyalty',
    r: 'rarity', rarity: 'rarity',
    s: 'set', set: 'set', e: 'set', edition: 'set',
    cn: 'number', number: 'number', collector: 'number',
    f: 'format', format: 'format',
    banned: 'banned', restricted: 'restricted',
    is: 'is', not: 'is',
    a: 'artist', artist: 'artist',
    wm: 'watermark', watermark: 'watermark',
    border: 'border',
    frame: 'frame',
    year: 'year', date: 'year',
    game: 'game',
    lang: 'lang', language: 'lang',
    layout: 'layout',
    name: 'name',
    tag: 'tag', otag: 'tag', art: 'arttag',
    oracleid: 'oracleid',
    ft: 'flavor', flavor: 'flavor',
    produces: 'produces',
    indicator: 'indicator', coloroindicator: 'indicator',
    devotion: 'devotion',
};

const ORDER_COLUMN_MAP = {
    name: 'name COLLATE NOCASE',
    set: 'set_code',
    released: 'released_at',
    rarity: RARITY_CASE_EXPR,
    color: 'color_mask',
    // NULL prices sort last regardless of direction, rather than interleaving.
    usd: 'CASE WHEN price_usd IS NULL THEN 1 ELSE 0 END, price_usd',
    eur: 'CASE WHEN price_eur IS NULL THEN 1 ELSE 0 END, price_eur',
    cmc: 'cmc',
    power: 'power_num',
    toughness: 'toughness_num',
    edhrec: 'edhrec_rank',
    artist: 'artist COLLATE NOCASE',
};
const DESC_BY_DEFAULT = new Set(['usd', 'eur', 'edhrec', 'released']);

/**
 * One compiled search query. Construct it and read whereSql/params/orderSql.
 * Never throws: an unparseable query degrades to "match everything" with
 * `ok: false` and an `error` the route can surface as a warning, rather
 * than 500ing the request.
 */
class ScryfallQuery {
    constructor(rawQuery) {
        this.raw = rawQuery || '';
        this.ok = true;
        this.error = null;
        this.tokens = [];
        this.pos = 0;
        this.freeTextTerms = [];

        try {
            const { cleanedQuery, order, direction, unique } = ScryfallQuery.extractModifiers(this.raw);
            this.unique = unique;
            this.tokens = ScryfallQuery.tokenize(cleanedQuery);
            this.ast = this.tokens.length === 0 ? { type: 'true' } : this.parseOr();

            const compiled = ScryfallQuery.compile(this.ast);
            this.whereSql = compiled.sql;
            this.params = compiled.params;
            this.freeText = this.freeTextTerms.join(' ').trim();

            const effectiveOrder = order || (this.freeTextTerms.length > 0 ? 'relevance' : 'name');
            this.isRelevanceOrder = effectiveOrder === 'relevance' && !!this.freeText;
            const dir = direction ? (direction === 'desc' ? 'DESC' : 'ASC') : (DESC_BY_DEFAULT.has(effectiveOrder) ? 'DESC' : 'ASC');

            if (this.isRelevanceOrder) {
                // SEARCH RELEVANCE: when the person didn't explicitly ask for an
                // order: and the query contains free text (the common "just type
                // a card name" case), rank by how the match relates to the CARD
                // NAME first — exact, then starts-with, then contains, then
                // everything else (oracle text / type line matches) — before
                // falling back to alphabetical. This directly targets "searching
                // Avacyn surfaces unrelated cards above Avacyn" / "Sol Ring
                // should outrank a card that merely contains the word Ring".
                // The three extra bound params (exact/prefix/substring) go BEFORE
                // the LIMIT/OFFSET params — see orderParams below and the route,
                // which builds the final param list in that exact order.
                this.orderSql = `CASE
                WHEN name = ? COLLATE NOCASE THEN 0
                WHEN name LIKE ? COLLATE NOCASE THEN 1
                WHEN name LIKE ? COLLATE NOCASE THEN 2
                ELSE 3
            END ASC, name COLLATE NOCASE ASC`;
            } else {
                this.orderSql = `${ORDER_COLUMN_MAP[effectiveOrder] || ORDER_COLUMN_MAP.name} ${dir}`;
            }
        } catch (err) {
            vLog('QUERY_PARSE_ERR', `Failed to compile search query "${this.raw}": ${err.message}`);
            this.ok = false;
            this.error = err.message;
            this.whereSql = '1=1';
            this.params = [];
            this.orderSql = 'name COLLATE NOCASE ASC';
            this.unique = 'cards';
            this.freeText = '';
            this.isRelevanceOrder = false;
        }
    }

    /** Extra ORDER BY params, which must be bound after the WHERE params. */
    get orderParams() {
        return this.isRelevanceOrder ? [this.freeText, `${this.freeText}%`, `%${this.freeText}%`] : [];
    }

    // --- modifiers -----------------------------------------------------------
    /**
     * Pulls order:/direction:/unique: out of the raw string before tokenizing.
     * Default is 'prints', NOT Scryfall's own 'cards' default: every matching
     * row is returned as-is, with no collapsing by oracle_id or
     * illustration_id. unique:cards / unique:art remain available as explicit
     * opt-ins via the query string.
     */
    static extractModifiers(rawQuery) {
        let q = rawQuery;
        let order = null;
        let direction = null;
        let unique = 'prints';
        q = q.replace(/\border:(\S+)/gi, (m0, v) => { order = v.toLowerCase(); return ' '; });
        q = q.replace(/\bdirection:(\S+)/gi, (m0, v) => { direction = v.toLowerCase(); return ' '; });
        q = q.replace(/\bunique:(\S+)/gi, (m0, v) => { unique = v.toLowerCase(); return ' '; });
        return { cleanedQuery: q.trim(), order, direction, unique };
    }

    // --- tokenizer -----------------------------------------------------------
    static tokenize(input) {
        const tokens = [];
        const n = input.length;
        let i = 0;

        while (i < n) {
            const ch = input[i];
            if (/\s/.test(ch)) { i++; continue; }
            if (ch === '(') { tokens.push({ type: 'lparen' }); i++; continue; }
            if (ch === ')') { tokens.push({ type: 'rparen' }); i++; continue; }

            let negate = false;
            if (ch === '-' && i + 1 < n && !/\s/.test(input[i + 1]) && input[i + 1] !== '-') { negate = true; i++; }
            let exact = false;
            if (input[i] === '!' && i + 1 < n && !/\s/.test(input[i + 1])) { exact = true; i++; }

            if (input[i] === '"') {
                let j = i + 1;
                let buf = '';
                while (j < n && input[j] !== '"') { buf += input[j]; j++; }
                i = (j < n) ? j + 1 : j;
                tokens.push({ type: 'text', value: buf, negate, exact });
                continue;
            }

            let j = i;
            let buf = '';
            while (j < n && !/\s/.test(input[j]) && input[j] !== '(' && input[j] !== ')') {
                if (input[j] === '"') {
                    buf += input[j]; j++;
                    while (j < n && input[j] !== '"') { buf += input[j]; j++; }
                    if (j < n) { buf += input[j]; j++; }
                    continue;
                }
                buf += input[j]; j++;
            }
            i = j;

            if (buf === '') continue;
            if (buf.toUpperCase() === 'OR' && !negate) { tokens.push({ type: 'or' }); continue; }
            if (buf.toUpperCase() === 'AND' && !negate) continue;   // implicit AND; the keyword is a no-op
            tokens.push({ type: 'word', value: buf, negate, exact });
        }
        return tokens;
    }

    /** Resolves `field:value` into a field node, or falls back to free text. */
    static parseWordToken(raw, negate) {
        const m = raw.match(/^([A-Za-z]+)(:|>=|<=|!=|<>|=|>|<)(.*)$/s);
        if (!m || !FIELD_ALIASES[m[1].toLowerCase()]) {
            return { type: 'freetext', value: stripQuotes(raw), negate };
        }
        return {
            type: 'field',
            field: FIELD_ALIASES[m[1].toLowerCase()],
            op: m[2] === '!=' ? '<>' : m[2],
            value: stripQuotes(m[3]),
            negate,
        };
    }

    // --- recursive-descent parser (uses this.pos / this.freeTextTerms) -------
    peek() { return this.tokens[this.pos]; }
    consume() { return this.tokens[this.pos++]; }

    parseOr() {
        let node = this.parseAnd();
        while (this.peek() && this.peek().type === 'or') {
            this.consume();
            node = { type: 'or', left: node, right: this.parseAnd() };
        }
        return node;
    }

    parseAnd() {
        const terms = [];
        while (this.peek() && this.peek().type !== 'or' && this.peek().type !== 'rparen') {
            const phrase = this.tryParseBareWordPhrase();
            if (phrase) { terms.push(phrase); continue; }

            const term = this.parseTerm();
            if (term && term.type === 'freetext' && term.quoted && !term.exact) this.freeTextTerms.push(term.value);
            terms.push(term);
        }
        if (terms.length === 0) return { type: 'true' };
        return terms.reduce((acc, t) => (acc ? { type: 'and', left: acc, right: t } : t), null);
    }

    /**
     * Greedily groups a run of consecutive, un-negated bare words that DON'T
     * resolve to a recognized field:value clause into a single multi-word
     * freetext phrase ("sol ring" -> one node) instead of two independently
     * ANDed single-word clauses. This is what lets both prefix-matching and
     * name-relevance scoring treat "sol ring" as one query rather than two.
     * Returns null when the cursor isn't on such a run.
     */
    tryParseBareWordPhrase() {
        const cur = this.peek();
        if (!cur || cur.type !== 'word' || cur.negate || cur.exact) return null;
        if (ScryfallQuery.parseWordToken(cur.value, false).type !== 'freetext') return null;

        const words = [];
        while (this.peek() && this.peek().type === 'word' && !this.peek().negate && !this.peek().exact) {
            const probe = ScryfallQuery.parseWordToken(this.peek().value, false);
            if (probe.type !== 'freetext') break;
            words.push(probe.value);
            this.consume();
        }

        const phrase = words.join(' ');
        this.freeTextTerms.push(phrase);
        return { type: 'freetext', value: phrase, negate: false, quoted: false, words };
    }

    parseTerm() {
        const tok = this.peek();
        if (!tok) return { type: 'true' };

        if (tok.type === 'lparen') {
            this.consume();
            const inner = this.parseOr();
            if (this.peek() && this.peek().type === 'rparen') this.consume();
            return inner;
        }
        // `!Name` / `!"Full Name"` — exact card-name match (Scryfall syntax).
        // Its own node type rather than routed through FTS, since it's a
        // precise structured comparison, not a text search.
        if (tok.exact) { this.consume(); return { type: 'exactname', value: tok.value, negate: !!tok.negate }; }
        if (tok.type === 'text') { this.consume(); return { type: 'freetext', value: tok.value, negate: !!tok.negate, quoted: true }; }
        if (tok.type === 'word') { this.consume(); return ScryfallQuery.parseWordToken(tok.value, !!tok.negate); }

        this.consume();
        return { type: 'true' };
    }

    // --- compiler ------------------------------------------------------------
    static negateIf(clause, negate) {
        return negate ? { sql: `NOT (${clause.sql})`, params: clause.params } : clause;
    }

    static compileField(node) {
        const builder = FIELD_CLAUSE_BUILDERS[node.field];
        if (!builder) return MATCH_ALL;
        try { return builder(node.op, node.value); } catch (e) { return MATCH_ALL; }
    }

    static compileFreeText(node) {
        let ftsQuery;
        if (node.quoted) {
            ftsQuery = `"${node.value.replace(/"/g, '""')}"`;
        } else {
            // Bare terms use FTS5 PREFIX matching per word ("liliana" ->
            // "liliana*", matching "Liliana's Contract"), which is the
            // intentionally narrow "fuzzy" behavior requested — it extends the
            // END of a word, it does NOT do edit-distance matching, so
            // "liliana" can never match "frederick". Multi-word bare phrases
            // ("sol ring") were grouped into one node by the parser and become
            // a single space-separated prefix query, which FTS5 treats as an
            // implicit AND of both prefixes.
            const words = (node.words && node.words.length ? node.words : [node.value]);
            const sanitized = words.map((w) => w.replace(/[^A-Za-z0-9'\u00C0-\u024F]/g, '')).filter(Boolean);
            if (sanitized.length === 0) return node.negate ? MATCH_NONE : MATCH_ALL;
            // Short words (<=3 chars) use an EXACT token match instead of a
            // prefix — a prefix like "sol*" matches "Soldier" in type lines
            // (found via live testing: "sol ring" surfaced every Soldier
            // creature mentioning "ring" in its rules text).
            ftsQuery = sanitized.map((w) => (w.length <= 3 ? w : `${w}*`)).join(' ');
        }

        // BUGFIX (found via live testing — "sol ring" pulling in "Ensoul Ring"/
        // "Ring Out"): FTS5's default MATCH semantics let each term in a
        // multi-word query satisfy the match in a DIFFERENT column of the same
        // row (e.g. "sol" hitting oracle_text while "ring" hits name on some
        // unrelated card) — it does not require the terms to co-occur in one
        // field. Column-scoping the same query string into two explicit
        // alternatives (name-only, or the combined rules-text columns) forces
        // every term in a phrase to land together in ONE field, eliminating
        // that cross-column false-positive class entirely while still matching
        // real oracle-text/type-line searches exactly as before.
        return ftsClause('{name}', `${ftsQuery} OR {type_line oracle_text flavor_text}: ${ftsQuery}`);
    }

    static compile(node) {
        if (!node) return MATCH_ALL;
        switch (node.type) {
            case 'true':
                return MATCH_ALL;
            case 'exactname':
                return ScryfallQuery.negateIf({ sql: 'name = ? COLLATE NOCASE', params: [node.value] }, node.negate);
            case 'and': {
                const l = ScryfallQuery.compile(node.left);
                const r = ScryfallQuery.compile(node.right);
                return { sql: `(${l.sql} AND ${r.sql})`, params: [...l.params, ...r.params] };
            }
            case 'or': {
                const l = ScryfallQuery.compile(node.left);
                const r = ScryfallQuery.compile(node.right);
                return { sql: `(${l.sql} OR ${r.sql})`, params: [...l.params, ...r.params] };
            }
            case 'freetext':
                return ScryfallQuery.negateIf(ScryfallQuery.compileFreeText(node), node.negate);
            case 'field':
                return ScryfallQuery.negateIf(ScryfallQuery.compileField(node), node.negate);
            default:
                return MATCH_ALL;
        }
    }

    /**
     * unique: dedup (Scryfall semantics). "cards" collapses multiple prints
     * down to one per oracle_id, keeping the most recently released printing;
     * "art" collapses to one per unique illustration; "prints" shows every
     * matching row. Built as an extra WHERE fragment restricting to the row
     * picked by a ROW_NUMBER() window over the SAME filter, rather than a
     * GROUP BY, so all the normally-selected columns stay available.
     */
    uniqueClause() {
        if (this.unique !== 'art' && this.unique !== 'cards') return MATCH_ALL;
        const groupExpr = this.unique === 'art' ? 'COALESCE(illustration_id, scryfall_id)' : 'COALESCE(oracle_id, scryfall_id)';
        return {
            sql: `scryfall_id IN (
                SELECT scryfall_id FROM (
                    SELECT scryfall_id, ROW_NUMBER() OVER (PARTITION BY ${groupExpr} ORDER BY released_at DESC, scryfall_id DESC) AS rn
                    FROM cards WHERE ${this.whereSql}
                ) WHERE rn = 1
            )`,
            params: [...this.params],
        };
    }

    /** Full WHERE fragment (filter + unique dedup) and its bound params. */
    where() {
        const unique = this.uniqueClause();
        return {
            sql: `(${this.whereSql}) AND (${unique.sql})`,
            params: [...this.params, ...unique.params],
        };
    }
}

// ============================================================================
// SECTION 16: EXPRESS HTTP SERVER & ROUTING
// ============================================================================
const app = express();
app.use(express.json());

// --- route helpers ----------------------------------------------------------
// Every handler previously repeated the same try/catch -> 500 JSON, the same
// UUID validation, and the same "parse these TEXT columns as JSON, null on
// failure" loop. Three helpers, applied at each call site.

const jsonError = (res, status, error) => res.status(status).json({ success: false, error });

/** Wraps a handler so any throw becomes a logged 500 instead of an unhandled
 *  rejection that the supervisor would have to catch by restarting us. */
function route(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (err) {
            vLog('API_ERR', `${req.method} ${req.path} failed: ${err.message}`);
            if (!res.headersSent) jsonError(res, 500, err.message);
        }
    };
}

/** Validated, lowercased :scryfallId, or null after sending a 400. */
function readCardId(req, res) {
    const id = String(req.params.scryfallId || '').toLowerCase();
    if (!UUID_RE.test(id)) { jsonError(res, 400, 'Invalid Scryfall ID format.'); return null; }
    return id;
}

/** Parses TEXT columns holding JSON in place; unparseable becomes null. */
function parseJsonColumns(row, keys) {
    for (const key of keys) {
        try { row[key] = row[key] ? JSON.parse(row[key]) : null; } catch (e) { row[key] = null; }
    }
    return row;
}

const CARD_JSON_COLUMNS = ['mtgjson_data', 'scryfall_data', 'legalities'];

// --- middleware -------------------------------------------------------------
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use((req, res, next) => {
    reqsThisSecond++;
    stats.totalRequests++;
    const startNano = process.hrtime.bigint();
    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startNano) / 1_000_000;
        if (res.statusCode >= 500) stats.status5xx++;
        else if (res.statusCode >= 400) stats.status4xx++;
        else stats.status2xx++;
        requestRing.push({ method: req.method, path: req.path, status: res.statusCode, ms: durationMs, ts: Date.now() });
        if (requestRing.length > REQUEST_RING_SIZE) requestRing.shift();
        tLog(req.method, req.path, res.statusCode, durationMs.toFixed(2));
    });
    next();
});

// Every route below reads/writes the database. If it's momentarily null
// (mid-restore, mid-restart-of-connection after a guarded rollback), fail
// fast and honestly with a 503 instead of throwing deep inside a handler.
app.use((req, res, next) => {
    if (!db && req.path !== '/api/health') {
        return jsonError(res, 503, 'Database temporarily unavailable (self-healing in progress). Please retry shortly.');
    }
    next();
});

setInterval(() => {
    stats.rps = reqsThisSecond;
    stats.peakRps = Math.max(stats.peakRps, reqsThisSecond);
    reqsThisSecond = 0;
    updateUI();
}, 1000);

app.use(express.static(PUBLIC_DIR));

// --- routes -----------------------------------------------------------------
app.get('/api/health', (req, res) => {
    res.json({
        success: true,
        status: stats.dbStatus,
        uptimeSeconds: Math.floor(process.uptime()),
        generation: dbGeneration,
        supervised: typeof process.send === 'function',
    });
});

app.get('/api/stats', (req, res) => {
    res.json({ success: true, data: stats, recentRequests: requestRing.slice(-50) });
});

app.get('/api/cards/:scryfallId/dump', route((req, res) => {
    const id = readCardId(req, res);
    if (!id) return;

    const card = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?').get(id);
    if (!card) return jsonError(res, 404, 'Card not found in database.');
    parseJsonColumns(card, CARD_JSON_COLUMNS);

    res.json({
        success: true,
        data: {
            card,
            sales: db.prepare('SELECT * FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC').all(id),
            images: db.prepare('SELECT * FROM image_cache WHERE scryfall_id = ?').all(id),
            metadata_tags: db.prepare('SELECT * FROM card_tags WHERE scryfall_id = ?').all(id),
            oracle_tags: card.oracle_id ? db.prepare('SELECT * FROM oracle_tags WHERE oracle_id = ?').all(card.oracle_id) : [],
            art_tags: card.illustration_id ? db.prepare('SELECT * FROM illustration_tags WHERE illustration_id = ?').all(card.illustration_id) : [],
            rulings: card.oracle_id ? db.prepare('SELECT * FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id) : [],
        },
    });
}));

app.post('/api/admin/restore', route(async (req, res) => {
    vLog('SYSTEM', 'Manual restore requested via /api/admin/restore.');
    const restored = await restoreFromBestAvailableSnapshot('manual-api-request');
    if (!restored) return jsonError(res, 404, 'No usable snapshot was available to restore from.');
    initDatabase();
    res.json({ success: true, message: 'Restored from the most recent usable snapshot.' });
}));

// Admin resync targets as data: each entry is "how do I kick this off".
// Async ones are deliberately fire-and-forget — the HTTP response confirms
// the trigger, not the completion, since a full resync can take hours.
const RESYNC_ACTIONS = {
    mtgjson: () => checkMtgJsonSync(true).catch((e) => vLog('MTGJSON_ERR', e.message)),
    manapool: () => { manapoolForceFlag.force = true; },
    scryfall: () => runScryfallBulkSync(true).catch((e) => vLog('SCRYFALL_ERR', e.message)),
    heal: () => runSelfAudit().catch((e) => vLog('AUDIT_ERR', e.message)),
    diskspace: () => runDiskSpaceAudit().catch((e) => vLog('DISK_AUDIT_ERR', e.message)),
};

app.post('/api/admin/resync/:source', route((req, res) => {
    const source = String(req.params.source || '').toLowerCase();
    const action = RESYNC_ACTIONS[source];
    if (!action) return jsonError(res, 400, `Unknown source. Use one of: ${Object.keys(RESYNC_ACTIONS).join(', ')}.`);
    action();
    res.json({ success: true, message: `${source} resync triggered.` });
}));

app.get('/cache/:scryfallId/:type.jpg', route(async (req, res) => {
    const id = readCardId(req, res);
    if (!id) { vLog('CACHE_ERR', `Rejected malformed scryfall_id in image request: ${req.params.scryfallId}`); return; }

    const type = String(req.params.type || '').toLowerCase();
    if (!IMAGE_TYPE_SET.has(type)) return jsonError(res, 400, `Invalid image type. Allowed: ${IMAGE_TYPES.join(', ')}`);
    const face = String(req.query.face || 'front').toLowerCase() === 'back' ? 'back' : 'front';

    // BUGFIX: now that the frontend's 3D flip card loads BOTH faces
    // unconditionally on every card view (not just on a flip click), a
    // back-face request happens for every single card shown — and the vast
    // majority of cards are single-faced. Without this check, every one of
    // those would hit Scryfall's CDN for a back image that will always 404,
    // forever (the earlier "try then fall back" version never cached the
    // negative result, so it re-attempted the doomed network call on
    // literally every view of every single-faced card). Checking the DB's own
    // `layout` column first — already local, already free — means a
    // non-double-faced card's "back" never touches the network at all and
    // always serves the one shared generic placeholder instantly.
    if (face === 'back') {
        let cardLayout = null;
        try { cardLayout = db.prepare('SELECT layout FROM cards WHERE scryfall_id = ?').get(id); }
        catch (e) { /* fall through to generic on lookup failure too */ }
        if (!cardLayout || !isDoubleFacedLayout(cardLayout.layout)) {
            ensureGenericCardBack();
            stats.cacheHits++;
            return res.sendFile(genericCardBackAssetPath());
        }
    }

    let cacheRow = null;
    try { cacheRow = db.prepare('SELECT rel_path, bytes FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?').get(id, type, face); }
    catch (e) { vLog('CACHE_ERR', `Lookup failed: ${e.message}`); }

    if (cacheRow) {
        const fullPath = path.join(IMG_CACHE_DIR, cacheRow.rel_path);
        if (fsSync.existsSync(fullPath) && fsSync.statSync(fullPath).size > 0) {
            stats.cacheHits++;
            recordImageHit(id, type, face).catch(() => {}); // fire-and-forget: never delay a response for a counter update
            queueImagePreload(id);                          // opportunistic: even on a hit, fill in any other sizes/faces still missing
            return res.sendFile(fullPath);
        }
        vLog('CACHE', `Cache row present but file missing/empty for ${id} (${type}/${face}) — evicting and re-fetching.`);
        try { db.prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?').run(id, type, face); } catch (e) { /* noop */ }
    }

    stats.cacheMisses++;
    queueForEnrichmentIfMissing(id); // an image miss is a good moment to check full card data isn't missing too
    vLog('CACHE', `Image cache MISS for ${id} (${type}/${face}). Fetching from Scryfall CDN (urgent priority)...`);
    const result = await fetchAndCacheImage(id, type, face, 'urgent');

    if (!result.ok) {
        // A requested 'back' face is never allowed to dead-end in a JSON
        // error: whether this card is genuinely single-faced (Scryfall has no
        // back art to give us — a normal, permanent 404) or the fetch merely
        // failed transiently, the frontend's flip button should always have
        // *something* to show. This is intentionally NOT written into
        // image_cache — it's not a real cached asset for this card, just a
        // stand-in — so a genuinely double-faced card that hit a transient
        // failure will still be retried for real on the next request.
        if (face === 'back') {
            ensureGenericCardBack();
            vLog('CACHE', `No real back face available for ${id} (${result.status === 404 ? '404 — likely single-faced' : `error: ${result.error || result.status}`}). Serving generic card back placeholder.`);
            return res.sendFile(genericCardBackAssetPath());
        }
        return jsonError(res, result.status || 500, result.error || 'Image not found on Scryfall.');
    }

    recordImageHit(id, type, face).catch(() => {}); // a live, on-demand fetch counts as a real hit
    queueImagePreload(id);
    return res.sendFile(result.path);
}));

const SEARCH_RESULT_COLUMNS = `
    scryfall_id, oracle_id, illustration_id, name, set_code, set_name, collector_number, rarity, type_line,
    mana_cost, cmc, colors, color_identity, power, toughness, loyalty, oracle_text,
    price_usd, price_usd_foil, price_eur, released_at, artist, layout, keywords, foil
`;

/**
 * Scryfall-syntax search, response shape modeled directly on Scryfall's own
 * `/cards/search` (object/total_cards/has_more/next_page/data), so existing
 * tooling built against that shape needs minimal changes. Paste a query
 * straight from scryfall.com/search into `q` and it should behave the same
 * way — see Section 15 for exactly what's covered.
 *
 * Keeps its own error handling rather than the shared `route()` wrapper,
 * because its error envelope is Scryfall's ({object:'error'}), not this
 * API's ({success:false}).
 */
app.get('/api/search', (req, res) => {
    const q = String(req.query.q || req.query.query || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    if (!q) return res.status(400).json({ object: 'error', code: 'bad_request', details: 'Missing q (or query) parameter.' });

    const compiled = new ScryfallQuery(q);
    vLog('QUERY', `Search: q="${q}" page=${page}${compiled.ok ? '' : ' (partial parse)'}`);

    try {
        const offset = (page - 1) * SEARCH_PAGE_SIZE;
        const where = compiled.where();

        const totalCards = db.prepare(`SELECT COUNT(*) AS cnt FROM cards WHERE ${where.sql}`).get(...where.params).cnt;
        // Param order is load-bearing: WHERE params, then the ORDER BY
        // relevance params, then LIMIT/OFFSET — matching the order the
        // placeholders appear in the statement text.
        const rows = db.prepare(`
            SELECT ${SEARCH_RESULT_COLUMNS}
            FROM cards WHERE ${where.sql} ORDER BY ${compiled.orderSql} LIMIT ? OFFSET ?
        `).all(...where.params, ...compiled.orderParams, SEARCH_PAGE_SIZE, offset);

        const hasMore = offset + rows.length < totalCards;
        vLog('QUERY_SUCCESS', `Search returned ${rows.length} of ${totalCards} total (page ${page}, unique:${compiled.unique}).`);

        const payload = { object: 'list', total_cards: totalCards, has_more: hasMore, data: rows };
        if (hasMore) payload.next_page = `/api/search?q=${encodeURIComponent(q)}&page=${page + 1}`;
        if (!compiled.ok) payload.warnings = [`Query could not be fully parsed: ${compiled.error}`];
        res.json(payload);
    } catch (err) {
        vLog('QUERY_ERR', `Search query failed: ${err.message}`);
        res.status(500).json({ object: 'error', code: 'search_failed', details: err.message });
    }
});

app.get('/api/cards/:scryfallId', route((req, res) => {
    const id = readCardId(req, res);
    if (!id) return;

    vLog('QUERY', `Fetching card details for ${id}`);
    const card = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?').get(id);
    if (!card) return jsonError(res, 404, 'Card not found in database.');
    parseJsonColumns(card, CARD_JSON_COLUMNS);

    const sales = db.prepare('SELECT date, price, condition, foil, language, quantity, source_date FROM manapool_sales WHERE scryfall_id = ? ORDER BY date DESC LIMIT 500').all(id);
    const imageInfo = db.prepare('SELECT type, face, cached_at FROM image_cache WHERE scryfall_id = ?').all(id);
    const metadataTags = db.prepare('SELECT tag, source FROM card_tags WHERE scryfall_id = ?').all(id);
    // Real Scryfall Tagger data — joined here (not stored in card_tags, see
    // Section 12/15) via the card's own oracle_id / illustration_id.
    const oracleTags = card.oracle_id
        ? db.prepare('SELECT DISTINCT slug, label FROM oracle_tags WHERE oracle_id = ? ORDER BY slug').all(card.oracle_id)
        : [];
    const artTags = card.illustration_id
        ? db.prepare('SELECT DISTINCT slug, label FROM illustration_tags WHERE illustration_id = ? ORDER BY slug').all(card.illustration_id)
        : [];
    const rulings = card.oracle_id
        ? db.prepare('SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY published_at ASC').all(card.oracle_id)
        : [];

    const tags = [
        ...metadataTags.map((t) => ({ tag: t.tag, label: t.tag, source: t.source || 'metadata' })),
        ...oracleTags.map((t) => ({ tag: `otag:${t.slug}`, label: t.label, source: 'oracle_tag' })),
        ...artTags.map((t) => ({ tag: `art:${t.slug}`, label: t.label, source: 'art_tag' })),
    ];

    if (card.scryfall_synced_at == null) queueForEnrichmentIfMissing(id);

    vLog('QUERY_SUCCESS', `Card record + ${sales.length} sales + ${tags.length} tags (${oracleTags.length} oracle, ${artTags.length} art) + ${rulings.length} rulings retrieved.`);
    res.json({ success: true, data: { card, historical_sales: sales, cached_images: imageInfo, tags, rulings } });
}));

// ============================================================================
// SECTION 17B: LIVE COLORISED LOG (web view of the TUI's log panel)
// ============================================================================
// JSON feed backing the /log page. `since` lets a poller ask for only what's
// new since its last successful poll (by entry id, not timestamp — ids are a
// strictly increasing sequence, so this is race-free even across restarts of
// the polling client). Without `since`, returns everything currently buffered.
app.get('/api/log', (req, res) => {
    const since = req.query.since !== undefined ? parseInt(req.query.since, 10) : null;
    res.json({ success: true, data: logRing.since(since), latest: logRing.seq });
});

// A small self-contained (no build step, no external assets) HTML page that
// polls /api/log and renders it like a terminal — same color-per-tag scheme
// vLog already uses for the blessed TUI (grey timestamp, bold colored tag,
// plain message), dark background, monospace, auto-scrolling to the newest
// line unless the user has scrolled up to read back through history.
const LIVE_LOG_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>MTG Oracle Daemon — Live Log</title>
<style>
    :root {
        --grey-fg: #94a3b8; --red-fg: #f87171; --yellow-fg: #fbbf24;
        --green-fg: #34d399; --cyan-fg: #22d3ee; --magenta-fg: #e879f9;
    }
    * { box-sizing: border-box; }
    body {
        margin: 0; background: #020617; color: #e2e8f0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px; height: 100vh; display: flex; flex-direction: column;
    }
    header {
        padding: 8px 12px; border-bottom: 1px solid #1e293b; display: flex;
        align-items: center; justify-content: space-between; flex-shrink: 0;
        background: rgba(2,6,23,0.9);
    }
    header h1 { font-size: 13px; margin: 0; color: var(--cyan-fg); letter-spacing: 0.05em; }
    header .status { color: var(--grey-fg); font-size: 11px; }
    header .status.live::before { content: '●'; color: var(--green-fg); margin-right: 5px; }
    header .status.stalled::before { content: '●'; color: var(--red-fg); margin-right: 5px; }
    #log { flex: 1; overflow-y: auto; padding: 10px 12px; white-space: pre-wrap; word-break: break-word; }
    .line { line-height: 1.5; }
    .ts { color: var(--grey-fg); }
    .tag { font-weight: bold; }
    .fg-red-fg { color: var(--red-fg); } .fg-yellow-fg { color: var(--yellow-fg); }
    .fg-green-fg { color: var(--green-fg); } .fg-cyan-fg { color: var(--cyan-fg); }
    .fg-magenta-fg { color: var(--magenta-fg); } .fg-grey-fg { color: var(--grey-fg); }
    ::-webkit-scrollbar { width: 8px; } ::-webkit-scrollbar-track { background: #020617; }
    ::-webkit-scrollbar-thumb { background: #334155; border-radius: 10px; }
</style>
</head>
<body>
    <header>
        <h1>MTG ORACLE DAEMON — LIVE LOG</h1>
        <span id="status" class="status live">connecting…</span>
    </header>
    <div id="log"></div>
    <script>
        const logEl = document.getElementById('log');
        const statusEl = document.getElementById('status');
        const MAX_DOM_LINES = 4000;
        let since = null;
        let stuckAtBottom = true;

        logEl.addEventListener('scroll', () => {
            stuckAtBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 40;
        });

        const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const fmtTime = (ts) => new Date(ts).toISOString().substring(11, 19);

        function render(entries) {
            if (!entries.length) return;
            logEl.insertAdjacentHTML('beforeend', entries.map(e =>
                '<div class="line"><span class="ts">[' + fmtTime(e.ts) + ']</span> ' +
                '<span class="tag fg-' + e.color + '">[' + esc(e.tag) + ']</span> ' +
                '<span class="msg">' + esc(e.msg) + '</span></div>'
            ).join(''));
            while (logEl.children.length > MAX_DOM_LINES) logEl.removeChild(logEl.firstChild);
            if (stuckAtBottom) logEl.scrollTop = logEl.scrollHeight;
        }

        async function poll() {
            try {
                const res = await fetch(since === null ? '/api/log' : '/api/log?since=' + since);
                const body = await res.json();
                if (body.success) {
                    render(body.data);
                    since = body.latest;
                    statusEl.textContent = 'live';
                    statusEl.className = 'status live';
                }
            } catch (e) {
                statusEl.textContent = 'reconnecting…';
                statusEl.className = 'status stalled';
            }
        }
        poll();
        setInterval(poll, 1500);
    <\/script>
</body>
</html>`;

app.get('/log', (req, res) => res.type('html').send(LIVE_LOG_PAGE));

app.get(/.*/, (req, res) => {
    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    if (!fsSync.existsSync(indexPath)) {
        res.send('<h1>MTG Oracle Daemon v4.0 (Bedrock)</h1><p>API is active. Drop your frontend in ./public/index.html</p>');
    } else {
        res.sendFile(indexPath);
    }
});

// ============================================================================
// SECTION 17: BOOTSTRAP & LIFECYCLE
// ============================================================================
/**
 * The shared shape of every periodic background worker: loop until shutdown,
 * run the task, swallow and log its failures, sleep, repeat — forever.
 * Four copies of this loop existed with only the ordering and the labels
 * differing.
 *
 *  - `leading: false` sleeps BEFORE the first run (MTGJSON/Scryfall, whose
 *    initial sync is kicked off separately by start()).
 *  - `leading: true` runs immediately (ManaPool/disk audit).
 *  - `retryDelayMs` is the (usually shorter) sleep after a failure, so a
 *    transient error doesn't cost a full cycle.
 */
async function runForever(label, task, { intervalMs, leading = false, retryDelayMs = null, onSleep = null }) {
    vLog(`${label}_WORKER`, `${label} background worker initialized.`);
    while (!shuttingDown) {
        if (!leading) {
            await sleep(intervalMs);
            if (shuttingDown) break;
        }
        try {
            await task();
            if (leading) {
                if (onSleep) onSleep();
                await sleep(intervalMs);
            }
        } catch (err) {
            vLog(`${label}_ERR`, `Worker iteration failed: ${err.message}`);
            await sleep(retryDelayMs || intervalMs);
        }
    }
}

const startMtgJsonWorker = () => runForever('MTGJSON', () => checkMtgJsonSync(), { intervalMs: MTGJSON_SYNC_INTERVAL_MS });
const startScryfallWorker = () => runForever('SCRYFALL', () => runScryfallBulkSync(), { intervalMs: SCRYFALL_SYNC_INTERVAL_MS });
const startDiskAuditWorker = () => runForever('DISK_AUDIT', () => runDiskSpaceAudit(), { intervalMs: DISK_AUDIT_INTERVAL_MS, leading: true });
const startManapoolWorker = () => runForever('MANAPOOL', async () => {
    await runManapoolSync(manapoolForceFlag.force);
    manapoolForceFlag.force = false;
}, {
    intervalMs: MANAPOOL_SYNC_INTERVAL_MS,
    leading: true,
    retryDelayMs: MANAPOOL_RETRY_DELAY_MS,
    onSleep: () => vLog('MANAPOOL_SLEEP', `Sync cycle complete. Sleeping ${MANAPOOL_SYNC_INTERVAL_MS / 3600000}h until next run.`),
});

async function start() {
    vLog('SYSTEM', 'Starting MTG Oracle Daemon v4.0 (Bedrock) initialization sequence...');
    await ensureDirectories();
    ensureGenericCardBack(); // synchronous, no network — the always-available fallback exists before anything else can run
    initDatabase();
    loadStatsSnapshot();     // restore lifetime counters/timestamps before the TUI or API can display them

    // REGRESSION FIX (this exact bug was fixed once already — a prior edit to
    // this file put `await rehydrateFromBackups()` and other slow work back in
    // front of app.listen(), which is precisely what caused a previously
    // reported ~15 minute delay before the web UI/API became reachable at all.
    // The webserver boots FIRST, full stop, and every genuinely slow step
    // (rehydration, the generic-back photo fetch, self-audit, all sync
    // pipelines) runs afterward in a fire-and-forget background chain that can
    // never block or interfere with it. Every route already has a `!db` guard
    // for the brief window before the DB connection exists, so this is always
    // safe. DO NOT move anything above this listen() call.
    app.listen(PORT, () => {
        vLog('SYSTEM', `Express HTTP Server listening on port ${PORT} — boot-critical path complete, UI is live.`);
    });
    sendToSupervisor({ type: 'ready' });

    (async () => {
        ensureGenericCardBackPhoto().catch((e) => vLog('CACHE_ERR', `Generic card back photo bootstrap failed unexpectedly: ${e.message}`));

        if (stats.cardCount === 0) {
            vLog('BOOT', 'Card table looks empty. Rehydrating from local backup archives in the background (bounded by a timeout so this can never hang anything)...');
            try {
                await withTimeout(rehydrateFromBackups(), BOOT_REHYDRATE_TIMEOUT_MS, 'boot-rehydrate');
            } catch (e) {
                vLog('BOOT_WARN', `Background rehydration did not complete cleanly (${e.message}) — normal sync pipelines will populate the database instead.`);
            }
            updateCounts();
        }

        await runSelfAudit();
        setInterval(() => { runSelfAudit().catch((e) => vLog('AUDIT_ERR', e.message)); }, SELF_HEAL_INTERVAL_MS);

        // Persist cumulative stats periodically so a crash/restart loses at
        // most this interval's worth of counting, not the whole history.
        setInterval(persistStatsSnapshot, STATS_PERSIST_INTERVAL_MS);

        // Initial sync then hand over to the periodic worker, whether or not
        // that first run succeeded — a failed first sync must not mean no
        // further attempts until the process restarts.
        checkMtgJsonSync()
            .then(() => vLog('SYSTEM', 'Initial MTGJSON check complete.'))
            .catch((e) => vLog('MTGJSON_ERR', `Initial sync failed: ${e.message}`))
            .finally(() => startMtgJsonWorker());

        runScryfallBulkSync()
            .then(() => vLog('SYSTEM', 'Initial Scryfall bulk check complete.'))
            .catch((e) => vLog('SCRYFALL_ERR', `Initial sync failed: ${e.message}`))
            .finally(() => startScryfallWorker());

        startManapoolWorker().catch((e) => vLog('MANAPOOL_ERR', `Worker crashed: ${e.message}`));
        runEnrichmentTrickleWorker().catch((e) => vLog('ENRICH_ERR', `Trickle worker crashed: ${e.message}`));
        startDiskAuditWorker().catch((e) => vLog('DISK_AUDIT_ERR', `Worker crashed: ${e.message}`));

        vLog('SYSTEM', 'All background subsystems (rehydration, audit, MTGJSON/ManaPool/Scryfall sync, enrichment, disk audit) now running.');
    })().catch((err) => {
        auditLog('ERROR', 'BOOT_BACKGROUND_ERR', `Background bootstrap chain hit an unexpected error: ${err.message}`);
    });
}

function gracefulShutdown(reason, intentional) {
    if (shuttingDown) return;
    shuttingDown = true;
    vLog('SYSTEM', `Graceful shutdown initiated (${reason}). Checkpointing database...`);
    if (intentional) sendToSupervisor({ type: 'shutdown-intentional' });

    const hardExitTimer = setTimeout(() => { try { process.exit(0); } catch (e) { /* noop */ } }, 5000);
    if (hardExitTimer.unref) hardExitTimer.unref();

    try {
        if (db) {
            persistStatsSnapshot(); // last chance to save the interval's worth of counting a clean stop would otherwise lose
            db.pragma('wal_checkpoint(TRUNCATE)');
            db.close();
        }
    } catch (e) { /* best effort — we're exiting regardless */ }
    clearTimeout(hardExitTimer);
    process.exit(0);
}

/**
 * Behavior change from earlier versions, made possible BY the supervisor
 * (Section 0): rather than logging an uncaught exception/rejection and
 * trying to "carry on" — which is exactly how a previous version hung
 * completely silently after boot (a stream callback threw, killed its own
 * read loop without firing 'error'/'end', and the surrounding Promise hung
 * forever while the process technically stayed "alive") — we now log as
 * loudly as possible, make a best-effort attempt to checkpoint the
 * database, and exit. The supervisor detects the exit within milliseconds
 * and restarts a clean worker automatically. Node's own documentation
 * explicitly recommends NOT resuming normal operation after
 * 'uncaughtException' for exactly this reason: the process is in an
 * undefined state, and pretending otherwise is how invisible hangs happen.
 */
let crashing = false;
function emergencyExit(reason, err) {
    if (crashing) return;
    crashing = true;
    stats.restartNotice = `Recovering from: ${reason} — supervisor will restart automatically.`;
    try { updateUI(); } catch (e) { /* noop */ }
    try { auditLog('CRITICAL', 'SYSTEM_CRITICAL', `${reason}: ${err && err.stack ? err.stack : String(err)}`); } catch (e) { /* noop */ }
    console.error(`[CRITICAL] ${reason}:`, err);
    try { if (db) { persistStatsSnapshot(); db.pragma('wal_checkpoint(PASSIVE)'); db.close(); } } catch (e) { /* best effort */ }
    setTimeout(() => process.exit(1), 300);
}

process.on('uncaughtException', (err) => emergencyExit('Uncaught Exception', err));
process.on('unhandledRejection', (reason) => emergencyExit('Unhandled Rejection', reason));
process.on('SIGINT', () => gracefulShutdown('SIGINT', true));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM', true));

start();
