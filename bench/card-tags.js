'use strict';

const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DB_PRAGMAS } = require('../backend/schema');
const { createCardTagUpserter } = require('../backend/card-tags');

const INSERT_SQL = 'INSERT INTO card_tags (scryfall_id, tag, source) VALUES (?, ?, ?) ON CONFLICT(scryfall_id, tag) DO NOTHING';
const TAGS = ['keyword:flying', 'frame:showcase', 'settype:core', 'full_art'];
const rows = Math.max(1, Number(process.argv[2]) || 25000);
const repeats = Math.max(1, Number(process.argv[3]) || 3);

function run(strategy) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-card-tags-'));
    const db = new Database(path.join(directory, 'bench.db'));
    try {
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec('CREATE TABLE card_tags (scryfall_id TEXT, tag TEXT, source TEXT DEFAULT \'metadata\', PRIMARY KEY (scryfall_id, tag)); CREATE INDEX idx_card_tags_tag ON card_tags(tag);');

        const cachedWrite = createCardTagUpserter({ getDb: () => db, log() {} });
        const legacyWrite = (id, tags) => {
            const statement = db.prepare(INSERT_SQL);
            db.transaction((values) => {
                for (const tag of values) statement.run(id, tag, 'metadata');
            })(tags);
        };
        const write = strategy === 'cached' ? cachedWrite : legacyWrite;

        const startedAt = performance.now();
        for (let index = 0; index < rows; index++) {
            write('card-' + index, TAGS, 'metadata');
        }
        const elapsedMs = performance.now() - startedAt;
        const tagRows = db.prepare('SELECT COUNT(*) AS count FROM card_tags').get().count;
        if (tagRows !== rows * TAGS.length) {
            throw new Error(strategy + ' wrote ' + tagRows + ' tags; expected ' + (rows * TAGS.length));
        }
        return {
            strategy,
            elapsedMs: Number(elapsedMs.toFixed(2)),
            cardsPerSecond: Math.round(rows / elapsedMs * 1000),
            tagRowsPerSecond: Math.round(tagRows / elapsedMs * 1000),
            cards: rows,
            tagRows,
        };
    } finally {
        db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

const samples = [];
for (let repeat = 0; repeat < repeats; repeat++) {
    const order = repeat % 2 === 0 ? ['legacy', 'cached'] : ['cached', 'legacy'];
    const sample = {};
    for (const strategy of order) sample[strategy] = run(strategy);
    samples.push(sample);
}
const summary = ['legacy', 'cached'].map((strategy) => {
    const durations = samples.map((sample) => sample[strategy].elapsedMs);
    const elapsedMs = median(durations);
    return {
        strategy,
        medianElapsedMs: elapsedMs,
        medianCardsPerSecond: Math.round(rows / elapsedMs * 1000),
        medianTagRowsPerSecond: Math.round(rows * TAGS.length / elapsedMs * 1000),
    };
});
const memoryDb = new Database(':memory:');
const sqliteVersion = memoryDb.prepare('SELECT sqlite_version() AS version').get().version;
memoryDb.close();
console.log(JSON.stringify({
    benchmark: 'Scryfall card-tag writes (production schema/index, temporary SQLite databases)',
    node: process.version,
    sqlite: sqliteVersion,
    rows,
    tagsPerCard: TAGS.length,
    repeats,
    samples,
    summary,
}, null, 2));
