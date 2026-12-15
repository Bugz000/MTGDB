'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { createSearchExecutor } = require('../lib/search-execution');
const { ensureSearchRevision } = require('../lib/search-revision');

const size = Number(process.argv[2] || 100000), rounds = Number(process.argv[3] || 12);
if (!Number.isSafeInteger(size) || size < 1000 || !Number.isSafeInteger(rounds) || rounds < 3) {
    throw new Error('Usage: node bench/search-invalidation.js [cards >= 1000] [rounds >= 3]');
}
function summary(values) {
    const s = values.slice().sort((a,b) => a-b), p = n => +s[Math.floor((s.length-1)*n)].toFixed(3);
    return { p50Ms: p(.5), p95Ms: p(.95) };
}
function queryFor(text) {
    const c = new ScryfallQuery(text), where = c.where();
    return { countSql: 'SELECT COUNT(*) cnt FROM cards WHERE ' + where.sql,
        pageSql: 'SELECT scryfall_id, name FROM cards WHERE ' + where.sql + ' ORDER BY ' + c.orderSql + ' LIMIT ? OFFSET ?',
        countParams: where.params, pageParams: [...where.params, ...c.orderParams, 175, 0] };
}
function run(db, writer, execute, unwrap, cardEvery = 0) {
    const queries = ['t:creature', 'c:r', 't:land', 'name:dragon'].map(queryFor);
    const image = writer.prepare('UPDATE image_cache SET hit_count = hit_count + 1 WHERE scryfall_id = ?');
    const sale = writer.prepare('INSERT INTO manapool_sales(id, scryfall_id, date, price) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET price = excluded.price');
    const card = writer.prepare('UPDATE cards SET price_usd = ? WHERE scryfall_id = ?');
    const times = [];
    for (const query of queries) execute(query);
    for (let i = 0; i < rounds; i++) {
        image.run('id-0'); sale.run('sale-0', 'id-0', i, i); if (cardEvery && i % cardEvery === 0) card.run(i + 0.5, 'id-0');
        for (const query of queries) {
            const start = performance.now();
            const result = unwrap(execute(query));
            times.push(performance.now() - start);
            assert.ok(result.totalCards >= result.rows.length);
        }
    }
    return summary(times);
}
function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-invalidation-'));
    const file = path.join(root, 'cards.db');
    let db, reader;
    try {
        db = new Database(file);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,type_line,oracle_text,color_mask) VALUES (?,?,?,?,?)');
        const image = db.prepare('INSERT INTO image_cache(scryfall_id,type,face,hit_count) VALUES (?,?,?,?)');
        db.transaction(() => {
            for (let i = 0; i < size; i++) insert.run('id-' + i, (i % 13 ? 'Card ' : 'Dragon ') + i,
                i % 3 ? 'Creature' : 'Land', i % 5 ? 'A companion walks.' : 'Flying creature.', i % 5 ? 8 : 1);
            image.run('id-0', 'small', 'front', 1);
        })();
        reader = new Database(file, { readonly: true });
        const baseline = createSearchExecutor(reader);
        const before = run(reader, db, baseline, result => result.result);
        const beforeMixed = run(reader, db, baseline, result => result.result, 4);
        ensureSearchRevision(db);
        const revised = createSearchExecutor(reader);
        const after = run(reader, db, revised, result => result.result);
        const afterMixed = run(reader, db, revised, result => result.result, 4);
        console.log(JSON.stringify({ benchmark: 'search invalidation under background writes', cards: size, rounds,
            requestsPerMode: rounds * 4, unrelatedWrites: { dataVersion: before, searchRevision: after }, mixedWrites: { dataVersion: beforeMixed, searchRevision: afterMixed },
            notes: 'Synthetic cards, one image and sale write per round, with a card-price write every fourth round in the mixed case. Measures SQL only, warm filesystem cache.' }, null, 2));
    } finally {
        reader?.close(); db?.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-search-invalidation-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main();
