'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { SEARCH_RESULT_COLUMNS } = require('../lib/routes/search');
const count = Number(process.argv[2] || 100000), rounds = Number(process.argv[3] || 12);
if (!Number.isSafeInteger(count) || count < 1000 || !Number.isSafeInteger(rounds) || rounds < 3) {
    throw new Error('Usage: node bench/search-page-plans.js [cards >= 1000] [rounds >= 3]');
}
function summary(times) {
    const s = times.slice().sort((a,b) => a-b), p = n => +s[Math.floor((s.length-1)*n)].toFixed(3);
    return { p50Ms: p(.5), p95Ms: p(.95) };
}
function textFor(i) {
    const fraction = ((i * 2654435761) >>> 0) / 4294967296;
    const words = [[.001,'rareword'],[.01,'scarceword'],[.05,'uncommonword'],[.2,'mediumword'],[.5,'commonword'],[.8,'frequentword']];
    return (i % 5 ? 'A companion walks. ' : 'Flying creature. ') + words.filter(([p]) => fraction < p).map(([,word]) => word).join(' ');
}
function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-plans-'));
    let db;
    try {
        db = new Database(path.join(root, 'cards.db'));
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,type_line,oracle_text,color_mask,set_code,cmc,oracle_id) VALUES (?,?,?,?,?,?,?,?)');
        db.transaction(() => {
            for (let i = 0; i < count; i++) insert.run('id-' + i, (i % 13 ? 'Card ' : 'Dragon ') + i,
                i % 3 ? 'Creature' : 'Land', textFor(i),
                i % 5 ? 8 : 1, 'abc', i % 8, 'oracle-' + (i % Math.ceil(count / 2)));
        })();
        const output = {};
        for (const text of ['t:creature','c:r','name:dragon','o:flying','set:abc','dragon','t:creature o:flying','o:absent','unique:cards o:flying','o:rareword','o:scarceword','o:uncommonword','o:mediumword','o:commonword','o:frequentword']) {
            const c = new ScryfallQuery(text), where = c.where();
            assert.ok(c.ok, text);
            const select = 'SELECT ' + SEARCH_RESULT_COLUMNS;
            const tail = ' ORDER BY ' + c.orderSql + ' LIMIT ? OFFSET ?';
            const direct = select + ' FROM cards WHERE ' + where.sql + tail;
            const materialized = 'WITH matched AS MATERIALIZED (SELECT cards.rowid AS rid FROM cards WHERE ' + where.sql + ') ' +
                select + ' FROM matched CROSS JOIN cards ON cards.rowid = matched.rid' + tail;
            const params = [...where.params, ...c.orderParams, 175, 0];
            const forced = select + ' FROM cards INDEXED BY idx_cards_name WHERE ' + where.sql + tail;
            const statements = { direct: db.prepare(direct), materialized: db.prepare(materialized), forced: db.prepare(forced) };
            assert.deepEqual(statements.direct.all(...params), statements.materialized.all(...params), text);
            assert.deepEqual(statements.direct.all(...params), statements.forced.all(...params), text);
            const times = { direct: [], materialized: [], forced: [] };
            for (let i = 0; i < rounds; i++) {
                for (const mode of i % 2 ? ['forced','materialized','direct'] : ['direct','materialized','forced']) {
                    const start = performance.now();
                    statements[mode].all(...params);
                    times[mode].push(performance.now()-start);
                }
            }
            output[text] = { direct: summary(times.direct), materialized: summary(times.materialized), forced: summary(times.forced),
                plans: Object.fromEntries([['direct',direct],['materialized',materialized],['forced',forced]].map(([name,sql]) =>
                    [name, db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail)])) };
        }
        console.log(JSON.stringify({ benchmark: 'search page plans', cards: count, rounds, output,
            notes: 'Warm synthetic SQLite pages. Both variants return identical rows. Materialization can be expensive for broad filters.' }, null, 2));
    } finally {
        db?.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-search-plans-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main();
