'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSearchExecutor } = require('../backend/search-execution');

test('count and page use one snapshot while another connection writes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-snapshot-'));
    const file = path.join(dir, 'cards.db');
    const reader = new Database(file);
    let writer;
    try {
        reader.pragma('journal_mode = WAL');
        reader.exec("CREATE TABLE cards (id INTEGER PRIMARY KEY); INSERT INTO cards VALUES (1)");
        writer = new Database(file);
        let inserted = false;
        reader.function('during_count', () => {
            if (!inserted) {
                writer.prepare('INSERT INTO cards VALUES (2)').run();
                inserted = true;
            }
            return 1;
        });
        const search = createSearchExecutor(reader);
        const query = {
            countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE during_count()',
            pageSql: 'SELECT id FROM cards ORDER BY id', countParams: [], pageParams: [],
        };
        assert.deepEqual(search(query).result, { totalCards: 1, rows: [{ id: 1 }] });
        assert.deepEqual(search(query).result, { totalCards: 2, rows: [{ id: 1 }, { id: 2 }] });
    } finally {
        writer?.close();
        reader.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
        fs.rmdirSync(dir);
    }
});

test('cancellation during the count skips the page and releases the transaction', () => {
    const db = new Database(':memory:');
    const flag = new Int32Array(new SharedArrayBuffer(4));
    let pages = 0;
    db.function('cancel_count', () => { Atomics.store(flag, 0, 1); return 1; });
    db.function('page_called', () => { pages++; return 1; });
    db.exec('CREATE TABLE cards (id INTEGER); INSERT INTO cards VALUES (1)');
    const search = createSearchExecutor(db);
    const query = {
        countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE cancel_count()',
        pageSql: 'SELECT page_called() FROM cards', countParams: [], pageParams: [],
    };
    try {
        assert.deepEqual(search(query, flag.buffer), { cancelled: true });
        assert.equal(pages, 0);
        assert.equal(db.inTransaction, false);
        assert.deepEqual(search(query, flag.buffer), { cancelled: true });
    } finally {
        db.close();
    }
});

test('count cache is bounded and invalidates after another connection commits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-search-count-'));
    const file = path.join(dir, 'cards.db');
    const writer = new Database(file);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE cards (id INTEGER PRIMARY KEY); INSERT INTO cards VALUES (1)');
    const reader = new Database(file, { readonly: true });
    let counts = 0;
    reader.function('count_probe', () => { counts++; return 1; });
    const execute = createSearchExecutor(reader, { maxCountEntries: 1 });
    const query = (id) => ({
        countSql: 'SELECT COUNT(*) AS cnt FROM cards WHERE id >= ? AND count_probe()',
        pageSql: 'SELECT id FROM cards WHERE id >= ? ORDER BY id',
        countParams: [id], pageParams: [id],
    });
    try {
        assert.equal(execute(query(1)).result.totalCards, 1);
        assert.equal(execute(query(1)).result.totalCards, 1);
        assert.equal(counts, 1);
        execute(query(2));
        execute(query(1));
        assert.equal(counts, 2, 'the first query was evicted');
        writer.exec('INSERT INTO cards VALUES (2)');
        assert.equal(execute(query(1)).result.totalCards, 2);
        assert.equal(counts, 4, 'the write invalidated the cached count');
    } finally {
        reader.close();
        writer.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
        fs.rmdirSync(dir);
    }
});
