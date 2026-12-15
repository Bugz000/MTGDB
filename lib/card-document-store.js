'use strict';

const fs = require('node:fs');
const { createStatementCache } = require('./statement-cache');
const statementFor = createStatementCache();

// SQLite remains the source of truth. Revisions make the optional document
// store safe across imports, deletes, restores and switches between modes.
function configureCardDocuments(db, enabled) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'card_document_meta'").get();
    if (!enabled && !exists) return;
    db.transaction(() => {
        if (!enabled) {
            db.exec('DROP TRIGGER IF EXISTS card_document_insert; DROP TRIGGER IF EXISTS card_document_update; DROP TRIGGER IF EXISTS card_document_delete; DELETE FROM card_document_meta;');
            return;
        }
        db.exec('CREATE TABLE IF NOT EXISTS card_document_meta (id INTEGER PRIMARY KEY, generation BLOB NOT NULL);' +
            'CREATE TABLE IF NOT EXISTS card_document_versions (id TEXT PRIMARY KEY, revision BLOB NOT NULL);');
        const initialized = db.prepare('SELECT 1 FROM card_document_meta WHERE id = 1').get();
        if (!initialized) db.exec('INSERT INTO card_document_meta VALUES (1, randomblob(16));');
        const mark = (id) => 'INSERT INTO card_document_versions VALUES (' + id + ', randomblob(16)) ' +
            'ON CONFLICT(id) DO UPDATE SET revision = excluded.revision;';
        db.exec('CREATE TRIGGER IF NOT EXISTS card_document_insert AFTER INSERT ON cards BEGIN ' + mark('new.scryfall_id') + ' END;' +
            'CREATE TRIGGER IF NOT EXISTS card_document_update AFTER UPDATE ON cards BEGIN ' +
            'INSERT INTO card_document_versions SELECT old.scryfall_id, randomblob(16) WHERE old.scryfall_id <> new.scryfall_id ' +
            'ON CONFLICT(id) DO UPDATE SET revision = excluded.revision;' + mark('new.scryfall_id') + ' END;' +
            'CREATE TRIGGER IF NOT EXISTS card_document_delete AFTER DELETE ON cards BEGIN ' + mark('old.scryfall_id') + ' END;');
    })();
}

function createCardDocumentReader({ dbPath, mode = process.env.MTG_CARD_STORE || 'sqlite',
    documentPath = process.env.MTG_LMDB_PATH || dbPath + '.lmdb', openLmdb, onError = () => {} } = {}) {
    let store;
    let attempted = false;
    const pending = new Set();
    const sql = (db, id) => statementFor(db, 'SELECT * FROM cards WHERE scryfall_id = ?').get(id);
    function open() {
        if (attempted || mode !== 'lmdb') return store;
        attempted = true;
        try {
            const openDatabase = openLmdb || require('lmdb').open;
            fs.mkdirSync(documentPath, { recursive: true });
            store = openDatabase({ path: documentPath, noSubdir: false });
        } catch (error) { onError(error); }
        return store;
    }
    function read(db, id) {
        if (mode !== 'lmdb') return sql(db, id);
        let version;
        try {
            const row = statementFor(db, 'SELECT hex(m.generation) AS generation, hex(v.revision) AS revision FROM card_document_meta m LEFT JOIN card_document_versions v ON v.id = ? WHERE m.id = 1').get(id);
            if (row) version = row.generation + ':' + row.revision;
        } catch (error) { return sql(db, id); }
        const documents = version && open();
        if (!documents) return sql(db, id);
        try {
            const cached = documents.get(id);
            if (cached && cached.version === version) return { ...cached.card };
        } catch (error) { onError(error); return sql(db, id); }
        const card = sql(db, id);
        if (card && pending.size < 256) {
            try {
                const write = Promise.resolve(documents.put(id, { version, card })).catch(onError).finally(() => pending.delete(write));
                pending.add(write);
            } catch (error) { onError(error); }
        }
        return card;
    }
    async function close() {
        await Promise.all(pending);
        if (store) await store.close();
        store = null;
    }
    return { read, close, flush: () => Promise.all(pending) };
}

module.exports = { configureCardDocuments, createCardDocumentReader };
