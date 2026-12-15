'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { createSqliteSearchPool } = require('../backend/sqlite-search-pool');
const { createCoalescedSearch } = require('../backend/coalesced-search');

const rows = Math.max(1000, Math.trunc(Number(process.argv[2]) || 100_000));
const samples = Math.max(1, Math.trunc(Number(process.argv[3]) || 3));
const burst = 32;

function search(term) {
    return {
        countSql: 'SELECT COUNT(*) AS cnt FROM cards_fts WHERE cards_fts MATCH ?',
        pageSql: 'SELECT rowid, name FROM cards_fts WHERE cards_fts MATCH ? ORDER BY rowid LIMIT 175',
        countParams: [term],
        pageParams: [term],
    };
}

function median(values) {
    return Number([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2));
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-coalesced-'));
    const dbPath = path.join(dir, 'cards.db');
    let db;
    let pool;
    try {
        db = new Database(dbPath);
        db.pragma('journal_mode = WAL');
        db.exec('CREATE TABLE cards (id INTEGER PRIMARY KEY); CREATE VIRTUAL TABLE cards_fts USING fts5(name, text)');
        const insert = db.prepare('INSERT INTO cards_fts(name, text) VALUES (?, ?)');
        const insertId = db.prepare('INSERT INTO cards(id) VALUES (?)');
        db.transaction(() => {
            for (let i = 0; i < rows; i++) {
                insertId.run(i + 1);
                insert.run('Card ' + i, 'creature common group' + (i % burst));
            }
        })();
        db.pragma('wal_checkpoint(TRUNCATE)');
        db.close();
        db = null;
        pool = createSqliteSearchPool({
            workerPath: path.resolve(__dirname, '../backend/sqlite-search-worker.js'), dbPath, size: 4,
        });
        await pool.warm();
        const terms = Array.from({ length: burst }, (_, i) => search('group' + i));
        const duplicate = Array(burst).fill(search('creature'));
        const expected = await pool.query(duplicate[0]);
        let executions = 0;
        const query = (input, options) => { executions++; return pool.query(input, options); };
        const coalesced = createCoalescedSearch(query);
        const results = {};
        for (const [workload, inputs] of [['duplicate', duplicate], ['distinct', terms]]) {
            const raw = [];
            const shared = [];
            for (let sample = 0; sample < samples; sample++) {
                for (const mode of sample % 2 ? ['shared', 'raw'] : ['raw', 'shared']) {
                    executions = 0;
                    const signals = inputs.map(() => new AbortController().signal);
                    const start = performance.now();
                    const answers = await Promise.all(inputs.map((input, i) => mode === 'raw'
                        ? query(input, { signal: signals[i] }) : coalesced(input, { signal: signals[i] })));
                    const elapsed = performance.now() - start;
                    if (workload === 'duplicate') for (const answer of answers) assert.deepEqual(answer, expected);
                    else answers.forEach((answer, i) => assert.equal(answer.totalCards, Math.floor((rows + burst - 1 - i) / burst)));
                    (mode === 'raw' ? raw : shared).push({ elapsed, executions });
                }
            }
            results[workload] = {
                directMs: median(raw.map((r) => r.elapsed)),
                coalescedMs: median(shared.map((r) => r.elapsed)),
                directExecutions: raw[0].executions,
                coalescedExecutions: shared[0].executions,
            };
        }
        console.log(JSON.stringify({ benchmark: 'in-flight SQLite search coalescing', node: process.version, rows, burst, samples, results }, null, 2));
    } finally {
        if (pool) await pool.close();
        if (db?.open) db.close();
        const root = fs.realpathSync(os.tmpdir());
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-coalesced-')) {
            throw new Error('Unexpected benchmark directory: ' + target);
        }
        const allowed = new Set(['cards.db', 'cards.db-wal', 'cards.db-shm', 'cards.db-journal']);
        const entries = fs.readdirSync(target, { withFileTypes: true });
        if (entries.some((entry) => !entry.isFile() || !allowed.has(entry.name))) throw new Error('Unexpected benchmark files');
        for (const entry of entries) fs.unlinkSync(path.join(target, entry.name));
        fs.rmdirSync(target);
    }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
