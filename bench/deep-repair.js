'use strict';

// Compare deep repair on the HTTP thread with the same work on a worker.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { createCardRepairService } = require('../backend/card-repair');
const { UUID_RE } = require('../backend/card-utils');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');

function arg(index, fallback, min, max) {
    const value = Number(process.argv[index] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid argument ' + index);
    return value;
}

async function measure(run) {
    const start = performance.now();
    const timer = new Promise((resolve) => setTimeout(() => resolve(performance.now() - start), 0));
    const result = await run();
    const elapsedMs = performance.now() - start;
    const timerMs = await timer;
    assert.equal(result.actions, 0);
    return { elapsedMs: +elapsedMs.toFixed(2), timerMs: +timerMs.toFixed(2) };
}

async function main() {
    const cards = arg(2, 100000, 1000, 1000000);
    const images = arg(3, 20000, 1, 1000000);
    const rounds = arg(4, 3, 1, 10);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-repair-bench-'));
    const dbPath = path.join(root, 'cards.db');
    let db, pool;
    try {
        fs.writeFileSync(path.join(root, 'shared.jpg'), 'image');
        db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.exec(`
            CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY);
            CREATE TABLE manapool_sales (scryfall_id TEXT);
            CREATE TABLE card_tags (scryfall_id TEXT);
            CREATE TABLE rulings (scryfall_id TEXT);
            CREATE TABLE image_cache (scryfall_id TEXT, type TEXT, face TEXT, rel_path TEXT, cached_at INTEGER);
        `);
        const card = db.prepare('INSERT INTO cards VALUES (?)');
        const image = db.prepare('INSERT INTO image_cache (scryfall_id, type, face, rel_path) VALUES (?, ?, ?, ?)');
        const id = (i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
        db.transaction(() => {
            for (let i = 0; i < cards; i++) card.run(id(i));
            for (let i = 0; i < images; i++) image.run(id(i), 'normal', 'front', 'shared.jpg');
        })();
        const repair = createCardRepairService({ getDb: () => db, imageCacheDir: root, uuidRegex: UUID_RE, log: () => {} });
        // Legacy sequential filesystem checks, for comparison with the worker.
        const direct = () => {
            const actions = repair.purgeOrphans() + repair.purgeMalformedCards();
            for (const row of db.prepare('SELECT rel_path FROM image_cache').iterate()) {
                const file = path.join(root, row.rel_path);
                assert.ok(fs.existsSync(file) && fs.statSync(file).size > 0);
            }
            return { actions };
        };
        pool = createSqliteSearchPool({ workerPath: path.join(__dirname, '..', 'backend', 'sqlite-repair-worker.js'), dbPath, size: 1 });
        const start = performance.now();
        await pool.warm();
        const startupMs = +(performance.now() - start).toFixed(2);
        const samples = [];
        for (let i = 0; i < rounds; i++) {
            samples.push({ direct: await measure(direct), worker: await measure(() => pool.query({ imageCacheDir: root })) });
        }
        console.log(JSON.stringify({ benchmark: 'deep repair event loop', node: process.version, cards, images, startupMs, samples }, null, 2));
    } finally {
        await pool?.close();
        db?.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-repair-bench-')) throw new Error('Unexpected temporary directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
