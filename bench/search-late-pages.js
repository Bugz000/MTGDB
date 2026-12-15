'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { streamJsonlGz } = require('../lib/json-streams');
const { mapScryfallCardToRow } = require('../lib/card-mapping');
const { createScryfallBatchRun } = require('../lib/scryfall-batch-run');
const { ScryfallQuery } = require('../lib/search-query');
const { buildSearchPageSql } = require('../lib/routes/search');

const source = process.argv[2], limit = Number(process.argv[3] || 30000);
const stride = Number(process.argv[4] || 4), rounds = Number(process.argv[5] || 9);
if (!source || ![limit, stride, rounds].every(n => Number.isSafeInteger(n) && n > 0) || rounds > 30) {
    throw new Error('Usage: node bench/search-late-pages.js <default-cards.jsonl.gz> [cards] [stride] [rounds]');
}
function median(values) {
    return +values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);
}
async function main() {
    const rows = [];
    let scanned = 0;
    await streamJsonlGz(source, (card, _stream, raw) => {
        if (scanned++ % stride === 0 && rows.length < limit && card.id) {
            rows.push({ row: mapScryfallCardToRow(card, 'benchmark', raw) });
        }
    });
    assert.ok(rows.length);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-late-pages-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name,type_line,oracle_text,flavor_text,content='cards',content_rowid='rowid')");
        const write = createScryfallBatchRun(db);
        db.transaction(() => { for (let i = 0; i < rows.length; i += 2500) write(rows.slice(i, i + 2500)); })();
        db.exec("INSERT INTO cards_fts(cards_fts) VALUES ('rebuild')");
        db.exec(FTS_TRIGGERS_SQL);
        const results = {};
        for (const text of ['dragon', 'flying', 'counter', 'draw', 'destroy', 'creature', 'sol ring']) {
            const query = new ScryfallQuery(text), where = query.where();
            const page = buildSearchPageSql(query, where);
            assert.ok(page.latePageSql);
            const direct = db.prepare(page.pageSql), late = db.prepare(page.latePageSql);
            results[text] = {};
            for (const offset of [0, 175]) {
                const params = [...where.params, ...query.orderParams, 175, offset];
                const lateParams = [...params, ...query.orderParams];
                assert.deepEqual(late.all(...lateParams), direct.all(...params), text);
                const times = { direct: [], late: [] };
                for (let i = 0; i < rounds; i++) {
                    for (const mode of i % 2 ? ['late', 'direct'] : ['direct', 'late']) {
                        const start = performance.now();
                        if (mode === 'direct') direct.all(...params); else late.all(...lateParams);
                        times[mode].push(performance.now() - start);
                    }
                }
                results[text][offset] = { directMs: median(times.direct), lateMs: median(times.late) };
            }
        }
        console.log(JSON.stringify({ benchmark: 'late relevance pages', cards: rows.length, rounds, results }, null, 2));
    } finally {
        db.close();
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-late-pages-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
