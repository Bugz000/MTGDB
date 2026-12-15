'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

function median(a) { return +a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(3); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-predicate-plans-'));
const db = new Database(path.join(dir, 'cards.db'));
try {
    applyBenchmarkPageSize(db);
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    const card = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id,released_at) VALUES (?,?,?,?,?)');
    const tag = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
    const oracle = db.prepare('INSERT INTO oracle_tags(tag_id,slug,oracle_id) VALUES (?,?,?)');
    const art = db.prepare('INSERT INTO illustration_tags(tag_id,slug,illustration_id) VALUES (?,?,?)');
    db.transaction(() => {
        for (let i = 0; i < 120000; i++) {
            const id = 'id-' + i, o = i % 7 ? 'o-' + (i % 60000) : null, a = i % 11 ? 'a-' + (i % 90000) : null;
            card.run(id, 'Card ' + i, o, a, (2000 + i % 26) + '-01-01');
            for (const t of [i % 3 ? 'keyword:haste' : 'keyword:flying', 'settype:expansion', 'border:black', 'full_art']) tag.run(id, t);
            if (i < 60000) oracle.run('t-' + i, 'theme-' + (i % 200 ? 'common' : 'rare'), 'o-' + i);
            if (i < 90000) art.run('t-' + i, 'art-' + (i % 300 ? 'common' : 'rare'), 'a-' + i);
        }
    })();
    const tagSql = '(EXISTS (SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag LIKE ?) OR ' +
        'EXISTS (SELECT 1 FROM oracle_tags WHERE oracle_id = cards.oracle_id AND slug LIKE ?) OR ' +
        'EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?))';
    const artSql = 'EXISTS (SELECT 1 FROM illustration_tags WHERE illustration_id = cards.illustration_id AND slug LIKE ?)';
    const output = {};
    for (const text of ['tag:flying', 'tag:rare', 'tag:missing', '-tag:flying', 'art:rare', 'art:missing', 'year:2020']) {
        const query = new ScryfallQuery(text), where = query.where();
        const legacy = text.startsWith('year:') ? 'substr(released_at,1,4) = ?'
            : (text.startsWith('-') ? 'NOT ' : '') + (text.startsWith('art:') ? artSql : tagSql);
        function statements(clause) {
            return [db.prepare('SELECT count(*) n FROM cards WHERE ' + clause),
                db.prepare('SELECT scryfall_id FROM cards WHERE ' + clause + ' ORDER BY scryfall_id LIMIT 175')];
        }
        const old = statements(legacy), next = statements(where.sql);
        const read = (pair, params) => [pair[0].get(...params), pair[1].all(...params)];
        // Year equality uses two bound values for the indexed range.
        assert.deepEqual(read(next, where.params), read(old, text.startsWith('year:') ? [text.slice(5)] : where.params), text);
        const oldParams = text.startsWith('year:') ? [text.slice(5)] : where.params;
        const times = { old: [], next: [] };
        for (let i = 0; i < 5; i++) for (const mode of i % 2 ? ['next', 'old'] : ['old', 'next']) {
            const start = performance.now();
            if (mode === 'old') read(old, oldParams); else read(next, where.params);
            times[mode].push(performance.now() - start);
        }
        output[text] = { oldMs: median(times.old), nextMs: median(times.next) };
    }
    console.log(JSON.stringify({ benchmark: 'search predicate plans', cards: 120000, output }, null, 2));
} finally {
    db.close();
    const target = fs.realpathSync(dir);
    if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
        !path.basename(target).startsWith('mtgdb-predicate-plans-')) throw Error('Unexpected temp directory');
    fs.rmSync(target, { recursive: true, force: true });
}
