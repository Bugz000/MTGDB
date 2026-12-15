'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { FTS_TRIGGERS_SQL } = require('../lib/schema');

const rows = Math.max(1000, Math.trunc(Number(process.argv[2]) || 50_000));
const samples = Math.max(1, Math.trunc(Number(process.argv[3]) || 3));
const legacy = "CREATE TRIGGER cards_fts_au AFTER UPDATE ON cards BEGIN " +
    "INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text) VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text); " +
    'INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text) VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text); END;';

function run(mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-fts-update-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
        db.exec('CREATE TABLE cards (id INTEGER PRIMARY KEY, name TEXT, type_line TEXT, oracle_text TEXT, flavor_text TEXT, price REAL);');
        const insert = db.prepare('INSERT INTO cards VALUES (?, ?, ?, ?, ?, ?)');
        db.transaction(() => {
            for (let i = 1; i <= rows; i++) insert.run(i, 'Card ' + i, 'Creature', 'Flying. Draw a card.', null, 1);
        })();
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid');");
        db.exec("INSERT INTO cards_fts(cards_fts) VALUES ('rebuild')");
        db.exec(FTS_TRIGGERS_SQL);
        if (mode === 'legacy') db.exec('DROP TRIGGER cards_fts_au; ' + legacy);
        db.pragma('wal_checkpoint(TRUNCATE)');
        const update = db.prepare('UPDATE cards SET price = price + 1, name = name, type_line = type_line, oracle_text = oracle_text, flavor_text = flavor_text WHERE id = ?');
        const start = performance.now();
        db.transaction(() => {
            for (let i = 1; i <= rows; i++) update.run(i);
        })();
        const elapsedMs = performance.now() - start;
        const walBytes = fs.existsSync(db.name + '-wal') ? fs.statSync(db.name + '-wal').size : 0;
        assert.equal(db.prepare('SELECT count(*) AS n FROM cards WHERE price = 2').get().n, rows);
        assert.equal(db.prepare("SELECT count(*) AS n FROM cards_fts WHERE cards_fts MATCH 'Flying'").get().n, rows);
        db.exec("INSERT INTO cards_fts(cards_fts, rank) VALUES ('integrity-check', 1)");
        return { elapsedMs, walBytes };
    } finally {
        db.close();
        // This directory was created exclusively for this run.
        const root = fs.realpathSync(os.tmpdir());
        const target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-fts-update-')) {
            throw new Error('Unexpected benchmark directory');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }
}

const results = { legacy: [], conditional: [] };
for (let i = 0; i < samples; i++) {
    for (const mode of i % 2 ? ['conditional', 'legacy'] : ['legacy', 'conditional']) results[mode].push(run(mode));
}
console.log(JSON.stringify({ benchmark: 'unchanged indexed fields on card updates', node: process.version, rows, samples, results }, null, 2));
