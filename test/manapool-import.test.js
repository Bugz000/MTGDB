'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManapoolImportService } = require('../backend/manapool-import');

const CARD_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_DATE = '2026-12-12';

function fakeDatabase({ existingIds = new Set(), onAudit = null } = {}) {
    const statements = [];
    const executions = [];
    return {
        statements,
        executions,
        exec(sql) { executions.push(sql); },
        prepare(sql) {
            statements.push(sql);
            if (sql.includes('INSERT INTO sync_state')) {
                return { run: (...params) => { executions.push({ syncState: params[1] }); return { changes: 1 }; } };
            }
            return {
                run(row, ...args) {
                    if (sql.includes('INSERT INTO import_audit')) {
                        if (onAudit) onAudit([row, ...args]);
                        return { changes: 1 };
                    }
                    const id = row.id;
                    if (existingIds.has(id)) return { changes: 0 };
                    existingIds.add(id);
                    return { changes: 1 };
                },
            };
        },
        transaction(callback) { return (...args) => callback(...args); },
    };
}

function createService({ db = fakeDatabase(), ledger = { exists: () => false }, batchSize = 10, calls = {} } = {}) {
    return {
        db,
        service: createManapoolImportService({
            getDb: () => db,
            getLedger: () => ledger,
            withImportLock: calls.withImportLock || ((_tag, task) => task()),
            updateCounts: calls.updateCounts || (() => {}),
            log: calls.log || (() => {}),
            batchSize,
        }),
    };
}

test('ManaPool import writes only new sales to the ledger and replays duplicate rows safely', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'singles.json');
    const entry = { scryfall_id: CARD_ID, price_cents_nm: 199 };
    fs.writeFileSync(filePath, JSON.stringify({ data: [entry, entry] }));

    const appended = [];
    const lockTags = [];
    const countUpdates = [];
    const logEntries = [];
    const ledger = {
        exists: () => false,
        append(rows, onError) { appended.push(...rows); if (onError) onError(null, rows.length); },
    };
    const { service } = createService({
        ledger,
        calls: {
            withImportLock(tag, task) { lockTags.push(tag); return task(); },
            updateCounts() { countUpdates.push(true); },
            log: (...args) => logEntries.push(args),
        },
    });

    const result = await service.ingestFile(filePath, SOURCE_DATE);
    assert.deepEqual(result, { cardsScanned: 2, newSalesAdded: 1, dupesSkipped: 1, recordErrors: 0 });
    assert.deepEqual(lockTags, ['manapool_ingest']);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].scryfall_id, CARD_ID);
    assert.equal(countUpdates.length, 1);
    assert.ok(logEntries.some(([tag]) => tag === 'MANAPOOL_PARSE'));
});

test('ManaPool ledger restore is safe when absent and idempotent when replayed', async () => {
    const row = { id: 'existing' };
    const existingIds = new Set(['existing']);
    const db = fakeDatabase({ existingIds });
    let replayCalls = 0;
    let ledgerPresent = false;
    const ledger = {
        exists: () => ledgerPresent,
        async replay(onRow) {
            replayCalls++;
            onRow(row);
            onRow(row);
            return { lines: 2, malformed: 3 };
        },
    };
    const { service } = createService({ db, ledger });
    assert.deepEqual(await service.restoreFromLedger(), { restored: 0, malformed: 0 });
    assert.equal(replayCalls, 0);

    ledgerPresent = true;

    existingIds.clear();
    assert.deepEqual(await service.restoreFromLedger(), { restored: 1, malformed: 3 });
    assert.equal(existingIds.size, 1);
    assert.equal(replayCalls, 1);
    assert.deepEqual(db.executions.filter((entry) => typeof entry === 'object').map((entry) => entry.syncState), ['pending', 'complete']);
    assert.ok(db.executions.includes('DROP INDEX IF EXISTS idx_sales_scryfall; DROP INDEX IF EXISTS idx_sales_lookup'));
    assert.ok(db.executions.includes('CREATE INDEX IF NOT EXISTS idx_sales_scryfall ON manapool_sales(scryfall_id)'));
    assert.ok(db.executions.includes('CREATE INDEX IF NOT EXISTS idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date)'));
});

test('failed ledger replay restores the lookup index and leaves a resumable marker', async () => {
    const db = fakeDatabase();
    const ledger = {
        exists: () => true,
        async replay(onRow) { onRow({ id: 'partial' }); throw new Error('ledger stream failed'); },
    };
    const { service } = createService({ db, ledger, batchSize: 1 });

    await assert.rejects(service.restoreFromLedger(), /ledger stream failed/);

    assert.ok(db.executions.includes('DROP INDEX IF EXISTS idx_sales_scryfall; DROP INDEX IF EXISTS idx_sales_lookup'));
    assert.ok(db.executions.includes('CREATE INDEX IF NOT EXISTS idx_sales_scryfall ON manapool_sales(scryfall_id)'));
    assert.ok(db.executions.includes('CREATE INDEX IF NOT EXISTS idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date)'));
    assert.deepEqual(db.executions.filter((entry) => typeof entry === 'object').map((entry) => entry.syncState), ['pending']);
});

test('ManaPool completeness audit records complete and partial imports with expected totals', () => {
    const audits = [];
    const db = fakeDatabase({ onAudit: (args) => audits.push(args) });
    const { service } = createService({ db });

    service.recordImportAudit(SOURCE_DATE, 20, {
        cardsScanned: 20,
        newSalesAdded: 14,
        dupesSkipped: 4,
        recordErrors: 2,
    });
    service.recordImportAudit(SOURCE_DATE, 21, {
        cardsScanned: 20,
        newSalesAdded: 14,
        dupesSkipped: 4,
        recordErrors: 2,
    });

    assert.deepEqual(audits.map((args) => args.slice(0, 6)), [
        [SOURCE_DATE, 20, 20, 2, 18, 'complete'],
        [SOURCE_DATE, 21, 20, 2, 18, 'partial'],
    ]);
    assert.ok(audits.every((args) => Number.isFinite(args[6])));
    assert.ok(db.statements.every((sql) => sql.includes('ON CONFLICT(date, source) DO UPDATE')));
});

test('ManaPool entry counter reports readable counts and tolerant missing-file errors', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-count-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'singles.json');
    fs.writeFileSync(filePath, JSON.stringify({ data: [{ id: 1 }, { id: 2 }] }));
    const { service } = createService();

    assert.deepEqual(await service.countEntries(filePath), { count: 2, cleanEnd: true, error: null });
    const missing = await service.countEntries(path.join(directory, 'missing.json'));
    assert.equal(missing.count, 0);
    assert.equal(missing.cleanEnd, false);
    assert.match(missing.error, /missing\.json/);
});
