'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { deriveMetadataTags } = require('../lib/card-mapping');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const source = process.argv[2];
if (!source) throw Error('Usage: node bench/search-tag-lookup.js <default-cards.jsonl.gz>');
const tagTableLayout = process.env.MTG_PROFILE_TAG_TABLE || 'rowid';
if (!['rowid', 'without-rowid'].includes(tagTableLayout)) throw Error('Invalid MTG_PROFILE_TAG_TABLE');
async function sample() {
    const input = fs.createReadStream(source), unzip = zlib.createGunzip();
    const reader = readline.createInterface({ input: input.pipe(unzip), crlfDelay: Infinity });
    const cards = [];
    let scanned = 0;
    try {
        for await (const line of reader) {
            if (scanned++ % 4 === 0 && line) cards.push(JSON.parse(line));
            if (cards.length === 30000) break;
        }
        return cards;
    } finally { reader.close(); input.destroy(); unzip.destroy(); }
}

async function main() {
    const cards = await sample(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-tag-lookup-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        if (tagTableLayout === 'without-rowid') db.exec("DROP INDEX IF EXISTS idx_card_tags_tag; DROP TABLE card_tags; CREATE TABLE card_tags (scryfall_id TEXT, tag TEXT, source TEXT DEFAULT 'metadata', PRIMARY KEY(scryfall_id, tag)) WITHOUT ROWID; CREATE INDEX idx_card_tags_tag ON card_tags(tag);");
        const card = db.prepare('INSERT INTO cards(scryfall_id,name,oracle_id,illustration_id) VALUES (?,?,?,?)');
        const tag = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
        const unique = new Set();
        let tagCount = 0;
        db.transaction(() => {
            for (const c of cards) {
                card.run(c.id, c.name, c.oracle_id || null, c.illustration_id || null);
                for (const t of deriveMetadataTags(c)) { tag.run(c.id, t); unique.add(t); tagCount++; }
            }
        })();
        const legacy = 'cards.rowid IN (SELECT c.rowid FROM cards c WHERE c.scryfall_id IN ' +
            '(SELECT scryfall_id FROM card_tags WHERE tag LIKE ?) ' +
            'UNION ALL SELECT c.rowid FROM cards c WHERE c.oracle_id IN (SELECT oracle_id FROM oracle_tags WHERE slug LIKE ?) ' +
            'UNION ALL SELECT c.rowid FROM cards c WHERE c.illustration_id IN (SELECT illustration_id FROM illustration_tags WHERE slug LIKE ?))';
        const output = {};
        for (const term of ['flying', 'rare', 'missing', 'frame', 'promo', 'keyword', 'a', '%']) {
            const where = new ScryfallQuery('tag:' + term).where();
            const prepare = sql => [
                db.prepare('SELECT count(*) n FROM cards WHERE ' + sql),
                db.prepare('SELECT scryfall_id FROM cards WHERE ' + sql + ' ORDER BY scryfall_id LIMIT 175'),
            ];
            const old = prepare(legacy), next = prepare(where.sql);
            const read = pair => [pair[0].get(...where.params), pair[1].all(...where.params)];
            assert.deepEqual(read(old), read(next));
            const times = { old: [], next: [] };
            for (let i = 0; i < 5; i++) for (const mode of i % 2 ? ['next', 'old'] : ['old', 'next']) {
                const start = performance.now();
                read(mode === 'old' ? old : next);
                times[mode].push(performance.now() - start);
            }
            const median = a => +a.slice().sort((x, y) => x - y)[2].toFixed(2);
            output[term] = { oldMs: median(times.old), nextMs: median(times.next) };
        }
        console.log(JSON.stringify({ cards: cards.length, tags: tagCount, uniqueTags: unique.size, tagTableLayout, output }, null, 2));
    } finally {
        db.close();
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-tag-lookup-')) throw Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
