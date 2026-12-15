'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../backend/schema');
const { ScryfallQuery } = require('../backend/search-query');
const { createSearchExecutor } = require('../backend/search-execution');

const rows = Math.max(1000, Math.trunc(Number(process.argv[2]) || 100_000));
const samples = Math.max(3, Math.trunc(Number(process.argv[3]) || 9));

function percentile(values, p) {
    const sorted = values.slice().sort((a, b) => a - b);
    return Number(sorted[Math.floor((sorted.length - 1) * p)].toFixed(3));
}

function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-snapshot-'));
    const file = path.join(dir, 'cards.db');
    let db;
    try {
        db = new Database(file);
        db.pragma('journal_mode = WAL');
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id, name, type_line, oracle_text) VALUES (?, ?, ?, ?)');
        db.transaction(() => {
            for (let i = 0; i < rows; i++) {
                insert.run('id-' + i, (i % 100 === 0 ? 'Swift ' : '') + 'Card ' + i,
                    'Creature', i % 10 === 0 ? 'Swift flight grants flying.' : 'A steady companion walks.');
            }
        })();
        const execute = createSearchExecutor(db, { maxCountEntries: 0 });
        const cachedExecute = createSearchExecutor(db);
        const results = {};
        for (const text of ['creature', 'swift', 'name:Card']) {
            const compiled = new ScryfallQuery(text);
            const where = compiled.where();
            const query = {
                countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + where.sql,
                pageSql: 'SELECT scryfall_id, name FROM cards WHERE ' + where.sql + ' ORDER BY ' + compiled.orderSql + ' LIMIT ? OFFSET ?',
                countParams: where.params,
                pageParams: [...where.params, ...compiled.orderParams, 175, 0],
            };
            const count = db.prepare(query.countSql);
            const page = db.prepare(query.pageSql);
            const direct = () => ({ totalCards: count.get(...query.countParams).cnt, rows: page.all(...query.pageParams) });
            const snapshot = () => execute(query).result;
            assert.deepEqual(snapshot(), direct());
            const cached = () => cachedExecute(query).result;
            assert.deepEqual(cached(), direct());
            const modes = { direct, snapshot, cached };
            const times = { direct: [], snapshot: [], cached: [] };
            for (let i = 0; i < samples; i++) {
                for (const mode of i % 2 ? ['cached', 'snapshot', 'direct'] : ['direct', 'snapshot', 'cached']) {
                    const start = performance.now();
                    modes[mode]();
                    times[mode].push(performance.now() - start);
                }
            }
            results[text] = Object.fromEntries(Object.entries(times).map(([mode, values]) =>
                [mode, { p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95) }]));
        }
        console.log(JSON.stringify({ benchmark: 'search snapshots', node: process.version, rows, samples, results }, null, 2));
    } finally {
        if (db?.open) db.close();
        const root = fs.realpathSync(os.tmpdir());
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-search-snapshot-')) {
            throw new Error('Unexpected benchmark directory: ' + target);
        }
        const allowed = new Set(['cards.db', 'cards.db-wal', 'cards.db-shm', 'cards.db-journal']);
        const entries = fs.readdirSync(target, { withFileTypes: true });
        if (entries.some((entry) => !entry.isFile() || !allowed.has(entry.name))) throw new Error('Unexpected benchmark files');
        for (const entry of entries) fs.unlinkSync(path.join(target, entry.name));
        fs.rmdirSync(target);
    }
}

main();
