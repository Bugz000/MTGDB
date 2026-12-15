'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ensureSearchRevision } = require('../lib/search-revision');
const { mapScryfallCardToRow, UPSERT_FROM_SCRYFALL_SQL } = require('../lib/card-mapping');

const count = Number(process.argv[2] || 50000), runs = Number(process.argv[3] || 3);
if (!Number.isSafeInteger(count) || count < 1000 || !Number.isSafeInteger(runs) || runs < 1 || runs > 10) {
    throw new Error('Usage: node bench/search-revision-writes.js [cards >= 1000] [runs]');
}
function measure(rows, revision) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-revision-writes-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        if (revision) ensureSearchRevision(db);
        const upsert = db.prepare(UPSERT_FROM_SCRYFALL_SQL);
        const write = db.transaction((start, end) => { for (let i = start; i < end; i++) upsert.run(rows[i]); });
        const batch = () => { for (let i = 0; i < rows.length; i += 2500) write(i, Math.min(rows.length, i + 2500)); };
        let start = performance.now(); batch(); const insertMs = performance.now() - start;
        for (const row of rows) row.price_usd = 2;
        start = performance.now(); batch(); const updateMs = performance.now() - start;
        for (const row of rows) row.price_usd = 1;
        assert.equal(db.prepare('SELECT count(*) n FROM cards').get().n, count);
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        return { insertMs, updateMs };
    } finally {
        db.close();
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-revision-writes-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
const rows = Array.from({ length: count }, (_, i) => mapScryfallCardToRow({
    id: 'id-' + i, name: 'Card ' + i, type_line: 'Creature', oracle_text: 'Flying and haste.',
    set: 'abc', rarity: 'common', cmc: i % 8, prices: { usd: '1' },
}, 'bench'));
const results = { baseline: [], revision: [] };
for (let i = 0; i < runs; i++) {
    for (const mode of i % 2 ? ['revision','baseline'] : ['baseline','revision']) {
        results[mode].push(measure(rows, mode === 'revision'));
    }
}
const median = values => +values.slice().sort((a,b) => a-b)[Math.floor(values.length / 2)].toFixed(2);
console.log(JSON.stringify({ benchmark: 'search revision write overhead', cards: count, runs,
    results: Object.fromEntries(Object.entries(results).map(([mode, samples]) => [mode, {
        insertMs: median(samples.map(x => x.insertMs)), updateMs: median(samples.map(x => x.updateMs)), samples,
    }])) }, null, 2));
