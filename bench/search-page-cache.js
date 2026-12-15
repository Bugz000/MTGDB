'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { ScryfallQuery } = require('../lib/search-query');
const { createSearchExecutor } = require('../lib/search-execution');
const { buildSearchCountSql, buildSearchPageSql } = require('../lib/routes/search');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-page-cache-'));
const db = new Database(path.join(dir, 'cards.db'));
try {
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    const card = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id,released_at,price_usd) VALUES (?,?,?,?,?,?)');
    const tag = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
    const art = db.prepare('INSERT INTO illustration_tags(tag_id,slug,illustration_id) VALUES (?,?,?)');
    db.transaction(() => {
        for (let i = 0; i < 120000; i++) {
            const id = 'id-' + i, illustration = i % 11 ? 'a-' + (i % 90000) : null;
            card.run(id, 'Card ' + i, 'o-' + i, illustration, (2000 + i % 26) + '-01-01', i / 100);
            for (const value of [i % 3 ? 'keyword:haste' : 'keyword:flying', 'settype:expansion', 'border:black', 'full_art']) tag.run(id, value);
            if (i < 90000) art.run('t-' + i, 'art-' + (i % 300 ? 'common' : 'rare'), 'a-' + i);
        }
    })();
    ensureSearchRevision(db);
    const normal = createSearchExecutor(db, { maxPageEntries: 0 });
    const cached = createSearchExecutor(db, { minPageMs: 0 });
    const output = {};
    for (const text of ['tag:flying', 'tag:rare', 'tag:missing', 'tag:haste', 'art:rare', 'art:missing', 'year:2020', 'set:missing']) {
        const compiled = new ScryfallQuery(text), where = compiled.where(), page = buildSearchPageSql(compiled, where);
        const params = [...where.params, ...compiled.orderParams, 175, 0];
        const query = { ...page, countSql: buildSearchCountSql(compiled, where), countParams: where.params,
            pageParams: params, latePageParams: page.latePageSql ? [...params, ...compiled.orderParams] : null };
        const expected = normal(query);
        assert.deepEqual(cached(query), expected);
        const times = { normal: [], cached: [] };
        for (let i = 0; i < 9; i++) for (const mode of i % 2 ? ['cached', 'normal'] : ['normal', 'cached']) {
            const start = performance.now(), result = (mode === 'normal' ? normal : cached)(query);
            times[mode].push(performance.now() - start);
            assert.deepEqual(result, expected);
        }
        const median = values => +values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);
        output[text] = { normalMs: median(times.normal), cachedMs: median(times.cached) };
    }
    console.log(JSON.stringify({ cards: 120000, output }, null, 2));
} finally {
    db.close();
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-page-cache-')) throw Error('Unexpected temp directory');
    fs.rmSync(target, { recursive: true, force: true });
}
