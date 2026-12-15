'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-unique-plans-'));
const db = new Database(path.join(dir, 'cards.db'));
try {
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    db.exec("DROP INDEX idx_cards_unique_oracle; DROP INDEX idx_cards_unique_art;");
    const card = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id,released_at) VALUES (?,?,?,?,?)');
    const tag = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
    db.transaction(() => {
        for (let i = 0; i < 120000; i++) {
            const id = 'id-' + i;
            card.run(id, 'Card ' + i, i % 7 ? 'o-' + (i % 60000) : null,
                i % 11 ? 'a-' + (i % 90000) : null, (2000 + i % 26) + '-01-01');
            tag.run(id, i % 3 ? 'keyword:haste' : 'keyword:flying');
        }
    })();
    const output = {};
    for (const text of ['unique:cards', 'unique:art', 'year:2020 unique:cards', 'tag:flying unique:cards',
        'tag:missing unique:art', 'tag:haste unique:art']) {
        const query = new ScryfallQuery(text);
        const group = query.unique === 'art' ? 'COALESCE(illustration_id, scryfall_id)' : 'COALESCE(oracle_id, scryfall_id)';
        const old = { sql: 'scryfall_id IN (SELECT scryfall_id FROM (SELECT scryfall_id, ROW_NUMBER() OVER (PARTITION BY ' +
            group + ' ORDER BY released_at DESC, scryfall_id DESC) AS rn FROM cards WHERE ' + query.whereSql + ') WHERE rn = 1)', params: query.params };
        const orderKey = "(CASE WHEN released_at IS NULL THEN '0!' WHEN typeof(released_at) = 'blob' THEN '2' || hex(released_at) || '!' ELSE '1' || hex(released_at) || '!' END) || " +
            "(CASE WHEN scryfall_id IS NULL THEN '0' WHEN typeof(scryfall_id) = 'blob' THEN '2' || hex(scryfall_id) ELSE '1' || hex(scryfall_id) END)";
        const next = { sql: 'scryfall_id IN (SELECT scryfall_id FROM (SELECT scryfall_id, MAX(' + orderKey + ') AS winner ' +
            'FROM cards WHERE ' + query.whereSql + ' GROUP BY ' + group + '))', params: query.params };
        const prepare = where => [
            db.prepare('SELECT count(*) n FROM cards WHERE ' + where.sql),
            db.prepare('SELECT scryfall_id FROM cards WHERE ' + where.sql + ' ORDER BY scryfall_id LIMIT 175'),
            where.params,
        ];
        const a = prepare(old), b = prepare(next);
        const read = p => [p[0].get(...p[2]), p[1].all(...p[2])];
        assert.deepEqual(read(a), read(b), text);
        const times = { old: [], next: [] };
        for (let i = 0; i < 5; i++) for (const mode of i % 2 ? ['next', 'old'] : ['old', 'next']) {
            const start = performance.now();
            read(mode === 'old' ? a : b);
            times[mode].push(performance.now() - start);
        }
        const median = values => +values.slice().sort((x, y) => x - y)[2].toFixed(2);
        output[text] = { oldMs: median(times.old), nextMs: median(times.next) };
    }
    console.log(JSON.stringify({ cards: 120000, output }, null, 2));
} finally {
    db.close();
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-unique-plans-')) throw Error('Unexpected temp directory');
    fs.rmSync(target, { recursive: true, force: true });
}
