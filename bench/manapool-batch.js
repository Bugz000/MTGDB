'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { DB_PRAGMAS, SCHEMA_SQL } = require('../lib/schema');
const { streamManapoolData } = require('../lib/manapool-stream');
const { expandManapoolEntryToRows } = require('../lib/manapool-rows');
const { BatchWriter } = require('../lib/batch-writer');
const { createManapoolLedgerOutbox } = require('../lib/manapool-ledger-outbox');
const { INSERT_SALE_SQL, createManapoolSaleBatchRun } = require('../lib/manapool-sale-batch');

const [source, sample = '2000', step = '40', repeat = '3', sizes = '64,80,88,90'] = process.argv.slice(2);
const limit = Number(sample), stride = Number(step), runs = Number(repeat);
const groupSizes = sizes.split(',').map(Number);
if (!source || ![limit, stride, runs].every(n => Number.isSafeInteger(n) && n > 0) || runs > 10 || !groupSizes.length || !groupSizes.every(n => Number.isSafeInteger(n) && n > 0) || new Set(groupSizes).size !== groupSizes.length) {
    throw new Error('Usage: node bench/manapool-batch.js <singles.json[.gz]> [sample] [stride] [runs] [groupRows,...]');
}

function run(rows, indexed, groupRows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-sales-batch-'));
    const db = new Database(path.join(dir, 'cards.db'));
    try {
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        if (!indexed) db.exec('DROP INDEX IF EXISTS idx_sales_lookup; DROP INDEX IF EXISTS idx_sales_scryfall');
        const outbox = createManapoolLedgerOutbox(db, {});
        const writer = new BatchWriter(db, INSERT_SALE_SQL, { size: 25000, onBatchWritten: outbox.enqueue,
            ...(groupRows ? { batchRun: createManapoolSaleBatchRun(db, groupRows) } : {}) });
        const start = performance.now();
        for (const row of rows) writer.push(row);
        writer.flush();
        const ms = performance.now() - start;
        const digest = crypto.createHash('sha256');
        for (const row of db.prepare('SELECT * FROM manapool_sales ORDER BY id').iterate()) digest.update(JSON.stringify(row));
        for (const row of db.prepare('SELECT * FROM manapool_ledger_outbox ORDER BY rowid').iterate()) digest.update(JSON.stringify(row));
        return { groupRows, ms: +ms.toFixed(2), microsecondsPerSale: +(ms * 1000 / writer.written).toFixed(2),
            written: writer.written, skipped: writer.skipped, digest: digest.digest('hex') };
    } finally {
        db.close();
        const root = fs.realpathSync(os.tmpdir()), target = fs.realpathSync(dir);
        if (path.dirname(target).toLowerCase() !== root.toLowerCase() || !path.basename(target).startsWith('mtgdb-sales-batch-')) {
            throw new Error('Unexpected temporary directory');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }
}

async function main() {
    const entries = [];
    let index = 0;
    await streamManapoolData(source, entry => {
        if (index++ % stride === 0 && entries.length < limit) entries.push(entry);
    });
    const rows = [];
    for (const entry of entries) {
        const id = String(entry.scryfall_id || entry.scryfallId || '').toLowerCase();
        if (id) rows.push(...expandManapoolEntryToRows(id, entry, '2026-12-15'));
    }
    assert.ok(rows.length);
    const results = {};
    for (const indexed of [true, false]) {
        const modes = Object.fromEntries(['single', ...groupSizes.map(size => 'batch' + size)].map(mode => [mode, []]));
        for (let i = 0; i < runs; i++) {
            const order = i % 2 ? Object.keys(modes).slice().reverse() : Object.keys(modes);
            for (const mode of order) {
                const groupRows = mode === 'single' ? null : Number(mode.slice(5));
                modes[mode].push(run(rows, indexed, groupRows));
            }
        }
        assert.equal(new Set(Object.values(modes).flat().map(r => r.digest)).size, 1);
        results[indexed ? 'indexed' : 'deferred'] = modes;
    }
    console.log(JSON.stringify({ benchmark: 'ManaPool sales batch writes', entries: entries.length, sales: rows.length, groupSizes, results,
        notes: 'Includes SQLite writes and transactional outbox serialization. Excludes ledger append and index construction.' }, null, 2));
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
