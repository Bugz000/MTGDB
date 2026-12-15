'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');
const Database = require('better-sqlite3');
const { SCHEMA_SQL, DB_PRAGMAS, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { mapScryfallCardToRow, deriveMetadataTags } = require('../lib/card-mapping');
const { createScryfallBatchRun } = require('../lib/scryfall-batch-run');
const { createCardTagUpserter } = require('../lib/card-tags');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');

const source = process.argv[2];
if (!source) throw Error('Usage: node bench/search-unique-index-writes.js <default-cards.jsonl.gz>');
async function sample() {
    const input = fs.createReadStream(source), unzip = zlib.createGunzip();
    const reader = readline.createInterface({ input: input.pipe(unzip), crlfDelay: Infinity });
    const items = [];
    let scanned = 0;
    try {
        for await (const line of reader) {
            if (scanned++ % 4 !== 0 || !line) continue;
            const card = JSON.parse(line), row = mapScryfallCardToRow(card, 'bench', line);
            row.updated_at = row.scryfall_synced_at = 123;
            items.push({ row, tags: deriveMetadataTags(card) });
            if (items.length === 8000) break;
        }
        return items;
    } finally { reader.close(); input.destroy(); unzip.destroy(); }
}
function run(items, indexed) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-unique-writes-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        if (!indexed) db.exec('DROP INDEX idx_cards_unique_oracle; DROP INDEX idx_cards_unique_art;');
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name,type_line,oracle_text,flavor_text,content='cards',content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        ensureSearchRevision(db);
        const cards = createScryfallBatchRun(db), tags = createCardTagUpserter({ getDb: () => db, log() {} });
        const batch = db.transaction(group => { cards(group); tags.batch(group, 'metadata'); });
        function write() {
            for (let i = 0; i < items.length; i += 2500) batch(items.slice(i, i + 2500));
        }
        write();
        const start = performance.now();
        write();
        const us = (performance.now() - start) * 1000 / items.length;
        db.exec("INSERT INTO cards_fts(cards_fts,rank) VALUES ('integrity-check',1)");
        const hash = crypto.createHash('sha256');
        for (const row of db.prepare('SELECT * FROM cards ORDER BY scryfall_id').iterate()) hash.update(JSON.stringify(row));
        return { us, digest: hash.digest('hex') };
    } finally {
        db.close();
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-unique-writes-')) throw Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
async function main() {
    const items = await sample(), times = { without: [], with: [] }, digests = new Set();
    for (let i = 0; i < 3; i++) for (const indexed of i % 2 ? [true, false] : [false, true]) {
        const result = run(items, indexed);
        times[indexed ? 'with' : 'without'].push(result.us);
        digests.add(result.digest);
    }
    assert.equal(digests.size, 1);
    const median = a => +a.slice().sort((x, y) => x - y)[1].toFixed(2);
    console.log(JSON.stringify({ cards: items.length, withoutUs: median(times.without), withUs: median(times.with) }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
