'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { SEARCH_RESULT_COLUMNS } = require('../lib/routes/search');
const count = Number(process.argv[2] || 100000), rounds = Number(process.argv[3] || 8);
if (!Number.isSafeInteger(count) || count < 1000 || !Number.isSafeInteger(rounds) || rounds < 3) {
    throw new Error('Usage: node bench/search-index-order.js [cards >= 1000] [rounds >= 3]');
}
function summary(values) {
    const s = values.slice().sort((a,b) => a-b), p = n => +s[Math.floor((s.length-1)*n)].toFixed(3);
    return { p50Ms: p(.5), p95Ms: p(.95) };
}
function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-index-order-'));
    let db;
    try {
        db = new Database(path.join(root, 'cards.db'));
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,type_line,oracle_text,oracle_id) VALUES (?,?,?,?,?)');
        const thresholds = [.001, .01, .03, .05, .1, .2, .5, .8];
        db.transaction(() => {
            for (let i = 0; i < count; i++) {
                const fraction = ((i * 2654435761) >>> 0) / 4294967296;
                const text = thresholds.map((p, n) => fraction < p ? 'term' + n : '').join(' ');
                insert.run('id-' + i, 'Card ' + (i % Math.ceil(count / 4)), 'Creature', text, 'oracle-' + i);
            }
        })();
        const output = {};
        for (let n = 0; n < thresholds.length; n++) {
            const query = new ScryfallQuery('o:term' + n), where = query.where();
            assert.equal(query.orderSql, 'name COLLATE NOCASE ASC');
            const select = 'SELECT ' + SEARCH_RESULT_COLUMNS;
            const tail = ' ORDER BY ' + query.orderSql + ', cards.rowid ASC LIMIT ? OFFSET ?';
            const statements = {
                direct: db.prepare(select + ' FROM cards WHERE ' + where.sql + tail),
                indexed: db.prepare(select + ' FROM cards INDEXED BY idx_cards_name WHERE ' + where.sql + tail),
            };
            const countDirect = db.prepare('SELECT COUNT(*) cnt FROM cards WHERE ' + where.sql);
            const countFts = db.prepare('SELECT COUNT(*) cnt FROM cards_fts WHERE cards_fts MATCH ?');
            const matches = countDirect.get(...where.params).cnt;
            assert.equal(countFts.get(where.params[0]).cnt, matches);
            const countTimes = { direct: [], fts: [] };
            for (let i = 0; i < rounds; i++) {
                for (const mode of i % 2 ? ['fts','direct'] : ['direct','fts']) {
                    const start = performance.now();
                    if (mode === 'fts') countFts.get(where.params[0]); else countDirect.get(...where.params);
                    countTimes[mode].push(performance.now()-start);
                }
            }
            const offsets = [...new Set([0, Math.floor(matches / 2 / 175) * 175])];
            output[thresholds[n]] = { matches, countPlans: { direct: summary(countTimes.direct), fts: summary(countTimes.fts) }, offsets: {} };
            for (const offset of offsets) {
                const params = [...where.params, 175, offset];
                assert.deepEqual(statements.direct.all(...params), statements.indexed.all(...params));
                const times = { direct: [], indexed: [] };
                for (let i = 0; i < rounds; i++) {
                    for (const mode of i % 2 ? ['indexed','direct'] : ['direct','indexed']) {
                        const start = performance.now();
                        statements[mode].all(...params);
                        times[mode].push(performance.now()-start);
                    }
                }
                output[thresholds[n]].offsets[offset] = { direct: summary(times.direct), indexed: summary(times.indexed) };
            }
        }
        console.log(JSON.stringify({ benchmark: 'FTS page ordering', cards: count, rounds, output,
            notes: 'Duplicate names and stable rowid ties. Warm SQLite; FTS selectivity varies by term. Both plans return identical rows.' }, null, 2));
    } finally {
        db?.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-search-index-order-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main();
