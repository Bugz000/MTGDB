'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL } = require('../lib/schema');
const { streamJsonPath } = require('../lib/json-streams');
const { expandManapoolEntryToRows } = require('../lib/manapool-rows');
const { BatchWriter } = require('../lib/batch-writer');
const { createManapoolLedgerOutbox } = require('../lib/manapool-ledger-outbox');
const { JsonlLedger } = require('../lib/jsonl-ledger');

const source = process.argv[2];
const limit = Number(process.argv[3] || 5000);
const stride = Number(process.argv[4] || 20);
if (!source || ![limit, stride].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Usage: node bench/manapool-lifecycle.js <singles.json[.gz]> [sample entries] [stride]');
}
const insertSql = 'INSERT INTO manapool_sales (id, scryfall_id, date, price, condition, foil, language, quantity, raw_data, source_date, ingested_at) ' +
    'VALUES (@id, @scryfall_id, @date, @price, @condition, @foil, @language, @quantity, @raw_data, @source_date, @ingested_at) ' +
    'ON CONFLICT(id) DO NOTHING';

function metric(ms, count) {
    return { ms: +ms.toFixed(2), microsecondsPerItem: +(ms * 1000 / count).toFixed(2) };
}

async function main() {
    const entries = [];
    const readStart = performance.now();
    const result = await streamJsonPath(source, 'data.*', (entry, _stream, counts) => {
        if ((counts.scanned - 1) % stride === 0 && entries.length < limit) entries.push(entry);
    }, { gunzip: source.toLowerCase().endsWith('.gz') });
    const readMs = performance.now() - readStart;
    assert.equal(result.errors, 0);
    const mapStart = performance.now();
    const rows = [];
    for (const entry of entries) {
        const id = String(entry.scryfall_id || entry.scryfallId || '').toLowerCase();
        if (id) rows.push(...expandManapoolEntryToRows(id, entry, '2026-12-15'));
    }
    const mapMs = performance.now() - mapStart;
    assert.ok(rows.length > 0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-lifecycle-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        const ledger = new JsonlLedger(path.join(dir, 'ledger.jsonl'));
        const outbox = createManapoolLedgerOutbox(db, ledger);
        const batches = [];
        const writer = new BatchWriter(db, insertSql, { size: 25000, onBatchWritten: outbox.enqueue,
            onFlush: ({ accepted }) => { if (accepted.length) batches.push(accepted); } });
        const writeStart = performance.now();
        for (const row of rows) writer.push(row);
        writer.flush();
        const writeMs = performance.now() - writeStart;
        const ledgerStart = performance.now();
        for (const batch of batches) await outbox.flush(batch);
        const ledgerMs = performance.now() - ledgerStart;
        const checkpointStart = performance.now();
        db.pragma('wal_checkpoint(TRUNCATE)');
        const checkpointMs = performance.now() - checkpointStart;
        assert.equal(db.prepare('SELECT count(*) AS n FROM manapool_sales').get().n, writer.written);
        assert.equal(db.prepare('SELECT count(*) AS n FROM manapool_ledger_outbox').get().n, 0);
        let ledgerRows = 0;
        await ledger.replay(() => { ledgerRows++; });
        assert.equal(ledgerRows, writer.written);
        console.log(JSON.stringify({ benchmark: 'ManaPool sale lifecycle', node: process.version, scanned: result.scanned,
            sampledEntries: entries.length, generatedSales: rows.length, writtenSales: writer.written, stride,
            stages: { readGunzipJsonStreamPerEntry: metric(readMs, result.scanned),
                normalizePerEntry: metric(mapMs, entries.length), normalizePerSale: metric(mapMs, rows.length),
                sqliteIndexesAndOutboxPerSale: metric(writeMs, writer.written),
                ledgerSerializeAppendAndOutboxDeletePerSale: metric(ledgerMs, writer.written),
                checkpointPerSale: metric(checkpointMs, writer.written) },
            notes: 'Read includes JSON parsing and samples evenly over the full archive. Normalization includes IDs and bounded raw JSON. Writes and ledger flush are measured separately; production can overlap them. Source is read only.' }, null, 2));
    } finally {
        db.close();
        const root = fs.realpathSync(os.tmpdir()), target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-manapool-lifecycle-')) {
            throw new Error('Unexpected temporary directory');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
