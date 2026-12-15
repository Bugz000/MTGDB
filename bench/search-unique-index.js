'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-unique-index-'));
const db = new Database(path.join(dir, 'cards.db'));
try {
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    const indexes = ['idx_cards_unique_oracle', 'idx_cards_unique_art'];
    const definitions = indexes.map(name => db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name).sql);
    for (const name of indexes) db.exec('DROP INDEX ' + name);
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
    const queries = ['unique:cards', 'unique:art', 'year:2020 unique:cards', 'tag:flying unique:cards', 'tag:haste unique:art'].map(text => {
        const w = new ScryfallQuery(text).where();
        return { text, params: w.params, count: db.prepare('SELECT count(*) n FROM cards WHERE ' + w.sql),
            page: db.prepare('SELECT scryfall_id FROM cards WHERE ' + w.sql + ' ORDER BY scryfall_id LIMIT 175') };
    });
    const read = q => [q.count.get(...q.params), q.page.all(...q.params)];
    const expected = queries.map(read), times = { without: {}, with: {} }, builds = [];
    function measure(mode) {
        for (let j = 0; j < queries.length; j++) {
            const q = queries[j], samples = [];
            for (let i = 0; i < 5; i++) {
                const start = performance.now(), result = read(q);
                samples.push(performance.now() - start);
                assert.deepEqual(result, expected[j]);
            }
            times[mode][q.text] = median(samples);
        }
    }
    function median(a) { return +a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2); }
    measure('without');
    const start = performance.now();
    for (const sql of definitions) db.exec(sql);
    builds.push(performance.now() - start);
    measure('with');
    console.log(JSON.stringify({ cards: 120000, indexBuildMs: median(builds), times }, null, 2));
} finally {
    db.close();
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-unique-index-')) throw Error('Unexpected temp directory');
    fs.rmSync(target, { recursive: true, force: true });
}
