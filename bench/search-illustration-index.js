'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-illustration-index-'));
const db = new Database(path.join(dir, 'cards.db'));
const index = 'CREATE INDEX idx_cards_illustration_id ON cards(illustration_id) WHERE illustration_id IS NOT NULL';
try {
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    db.exec('DROP INDEX idx_cards_illustration_id');
    const card = db.prepare('INSERT INTO cards(scryfall_id,name,illustration_id) VALUES (?,?,?)');
    const art = db.prepare('INSERT INTO illustration_tags(tag_id,slug,illustration_id) VALUES (?,?,?)');
    db.transaction(() => {
        for (let i = 0; i < 120000; i++) {
            card.run('id-' + i, 'Card ' + i, i % 11 ? 'a-' + (i % 90000) : null);
            if (i < 90000) art.run('t-' + i, 'art-' + (i % 300 ? 'common' : 'rare'), 'a-' + i);
        }
    })();
    const queries = ['art:rare', 'art:missing', 'art:common', '-art:rare'].map(text => {
        const where = new ScryfallQuery(text).where();
        return {
            text, params: where.params,
            count: db.prepare('SELECT count(*) n FROM cards WHERE ' + where.sql),
            page: db.prepare('SELECT scryfall_id FROM cards WHERE ' + where.sql + ' ORDER BY scryfall_id LIMIT 175'),
        };
    });
    const read = q => [q.count.get(...q.params), q.page.all(...q.params)];
    const expected = queries.map(read);
    const times = Object.fromEntries(queries.map(q => [q.text, { without: [], with: [] }]));
    const build = [];
    for (let i = 0; i < 5; i++) {
        for (const mode of i % 2 ? ['with', 'without'] : ['without', 'with']) {
            if (mode === 'with') {
                const start = performance.now();
                db.exec(index);
                build.push(performance.now() - start);
            } else {
                db.exec('DROP INDEX IF EXISTS idx_cards_illustration_id');
            }
            for (let j = 0; j < queries.length; j++) {
                const q = queries[j], start = performance.now(), actual = read(q);
                times[q.text][mode].push(performance.now() - start);
                assert.deepEqual(actual, expected[j]);
            }
            // The next indexed run must rebuild the same index.
            if (mode === 'with') db.exec('DROP INDEX ' + 'idx_cards_illustration_id');
        }
    }
    const median = a => +a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2);
    console.log(JSON.stringify({
        cards: 120000, indexBuildMs: median(build),
        queries: Object.fromEntries(Object.entries(times).map(([text, t]) =>
            [text, { withoutMs: median(t.without), withMs: median(t.with) }])),
    }, null, 2));
} finally {
    db.close();
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-illustration-index-')) throw Error('Unexpected temp directory');
    fs.rmSync(target, { recursive: true, force: true });
}
