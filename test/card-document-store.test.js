'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { configureCardDocuments, createCardDocumentReader } = require('../lib/card-document-store');

function database() {
    const db = new Database(':memory:');
    db.exec("CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, name TEXT); INSERT INTO cards VALUES ('a', 'Alpha');");
    return db;
}

test('document revisions track inserts, updates, key changes and deletes', () => {
    const db = database();
    configureCardDocuments(db, true);
    const revision = (id) => db.prepare('SELECT hex(revision) AS revision FROM card_document_versions WHERE id = ?').get(id)?.revision;
    db.exec("UPDATE cards SET name = 'Updated' WHERE scryfall_id = 'a'");
    const first = revision('a');
    assert.ok(first);
    db.exec("UPDATE cards SET scryfall_id = 'b' WHERE scryfall_id = 'a'");
    assert.notEqual(revision('a'), first);
    assert.ok(revision('b'));
    const beforeDelete = revision('b');
    db.exec("DELETE FROM cards WHERE scryfall_id = 'b'");
    assert.notEqual(revision('b'), beforeDelete);
    db.exec("INSERT INTO cards VALUES ('b', 'Beta')");
    configureCardDocuments(db, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM card_document_meta').get().n, 0);
    db.close();
});

test('document reads reject stale entries and survive mode changes', async () => {
    const db = database();
    configureCardDocuments(db, true);
    const entries = new Map();
    const reader = createCardDocumentReader({ dbPath: ':memory:', documentPath: os.tmpdir(), mode: 'lmdb',
        openLmdb: () => ({ get: (key) => entries.get(key), put: async (key, value) => entries.set(key, structuredClone(value)), close: () => {} }) });
    assert.equal(reader.read(db, 'a').name, 'Alpha');
    await reader.close();
    db.exec("UPDATE cards SET name = 'Updated' WHERE scryfall_id = 'a'");
    const second = createCardDocumentReader({ dbPath: ':memory:', documentPath: os.tmpdir(), mode: 'lmdb',
        openLmdb: () => ({ get: (key) => entries.get(key), put: async (key, value) => entries.set(key, structuredClone(value)), close: () => {} }) });
    assert.equal(second.read(db, 'a').name, 'Updated');
    db.exec("DELETE FROM cards WHERE scryfall_id = 'a'");
    assert.equal(second.read(db, 'a'), undefined);
    await second.close();
    configureCardDocuments(db, false);
    db.exec("INSERT INTO cards VALUES ('a', 'New generation')");
    configureCardDocuments(db, true);
    const third = createCardDocumentReader({ dbPath: ':memory:', documentPath: os.tmpdir(), mode: 'lmdb',
        openLmdb: () => ({ get: (key) => entries.get(key), put: async (key, value) => entries.set(key, structuredClone(value)), close: () => {} }) });
    assert.equal(third.read(db, 'a').name, 'New generation');
    await third.close();
    db.close();
});

let hasLmdb = true;
try { require.resolve('lmdb'); } catch { hasLmdb = false; }
test('real LMDB persists card documents across reader restarts', { skip: !hasLmdb }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-documents-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = database();
    configureCardDocuments(db, true);
    const options = { dbPath: path.join(dir, 'cards.db'), mode: 'lmdb', onError: (error) => { throw error; } };
    const first = createCardDocumentReader(options);
    assert.equal(first.read(db, 'a').name, 'Alpha');
    await first.close();
    assert.ok(fs.existsSync(path.join(options.dbPath + '.lmdb', 'data.mdb')));
    const second = createCardDocumentReader(options);
    assert.equal(second.read(db, 'a').name, 'Alpha');
    db.exec("UPDATE cards SET name = 'Beta' WHERE scryfall_id = 'a'");
    assert.equal(second.read(db, 'a').name, 'Beta');
    await second.close();
    db.close();
});

test('parallel detail workers share the document environment safely', { skip: !hasLmdb }, async (t) => {
    const { Worker } = require('node:worker_threads');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-doc-workers-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'cards.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec("CREATE TABLE cards (scryfall_id TEXT PRIMARY KEY, name TEXT); INSERT INTO cards VALUES ('a', 'Alpha')");
    configureCardDocuments(db, true);
    db.close();
    const source = [
        "const { workerData } = require('node:worker_threads');",
        "const Database = require(workerData.sqlite);",
        "const { createCardDocumentReader } = require(workerData.store);",
        "const db = new Database(workerData.dbPath, { readonly: true });",
        "const reader = createCardDocumentReader({ dbPath: workerData.dbPath, mode: 'lmdb', onError: (error) => { throw error; } });",
        "const read = db.transaction(() => reader.read(db, 'a'));",
        "for (let i = 0; i < 100; i++) if (read().name !== 'Alpha') throw Error('Invalid card');",
        "reader.close().then(() => db.close());",
    ].join('\n');
    const workerData = { dbPath, sqlite: require.resolve('better-sqlite3'), store: require.resolve('../lib/card-document-store') };
    await Promise.all(Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
        const worker = new Worker(source, { eval: true, workerData });
        worker.on('error', reject);
        worker.on('exit', (code) => code ? reject(new Error('Worker exit ' + code)) : resolve());
    })));
    assert.ok(fs.existsSync(path.join(dbPath + '.lmdb', 'data.mdb')));
});
