'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createManapoolImportService } = require('../lib/manapool-import');

const CARD_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_DATE = '2026-12-12';

function fakeDatabase({ existingIds = new Set(), onAudit = null } = {}) {
    const statements = [];
    const executions = [];
    const outbox = new Map();
    const states = new Map();
    let transactionCount = 0;
    return {
        statements,
        executions,
        outbox,
        get transactionCount() { return transactionCount; },
        exec(sql) { executions.push(sql); },
        prepare(sql) {
            statements.push(sql);
            if (sql.includes('INSERT INTO manapool_ledger_outbox')) {
                return { run(id, json) { outbox.set(id, json); return { changes: 1 }; } };
            }
            if (sql.includes('SELECT id FROM manapool_ledger_outbox')) {
                return { all() { return [...outbox.keys()].map((id) => ({ id })); } };
            }
            if (sql.includes('SELECT rows_json FROM manapool_ledger_outbox')) {
                return { get(id) { return outbox.has(id) ? { rows_json: outbox.get(id) } : undefined; } };
            }
            if (sql.includes('DELETE FROM manapool_ledger_outbox')) {
                return { run(id) { return { changes: Number(outbox.delete(id)) }; } };
            }
            if (sql.includes('SELECT value FROM sync_state')) {
                return { get(key) { return states.has(key) ? { value: states.get(key) } : undefined; } };
            }
            if (sql.includes('DELETE FROM sync_state')) {
                return { run(key) { states.delete(key); return { changes: 1 }; } };
            }
            if (sql.includes('INSERT INTO sync_state')) {
                return { run(key, value) {
                    states.set(key, value);
                    if (key === 'manapool_ledger_restore_state') executions.push({ syncState: value });
                    return { changes: 1 };
                } };
            }
            if (sql.includes("RETURNING id")) {
                return { all(values) {
                    const inserted = [];
                    for (let i = 0; i < values.length; i += 11) {
                        const id = values[i];
                        if (!existingIds.has(id)) { existingIds.add(id); inserted.push({ id }); }
                    }
                    return inserted;
                } };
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
        transaction(callback) {
            const run = (...args) => { transactionCount++; return callback(...args); };
            run.immediate = run;
            return run;
        },
    };
}

function createService({ db = fakeDatabase(), ledger = { exists: () => false }, batchSize = undefined, calls = {} } = {}) {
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
    assert.deepEqual(result, { cardsScanned: 2, fileEntries: 2, cleanEnd: true, newSalesAdded: 1, dupesSkipped: 1, recordErrors: 0 });
    assert.deepEqual(lockTags, ['manapool_ingest']);
    assert.equal(appended.length, 1);
    assert.equal(appended[0].scryfall_id, CARD_ID);
    assert.equal(countUpdates.length, 1);
    assert.ok(logEntries.some(([tag]) => tag === 'MANAPOOL_PARSE'));
});

test('ManaPool ingestion waits for queued ledger appends before resolving', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-ledger-wait-'));
    const filePath = path.join(directory, 'singles.json');
    t.after(() => {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        fs.rmdirSync(directory);
    });
    fs.writeFileSync(filePath, JSON.stringify({ data: [{ scryfall_id: CARD_ID, price_cents_nm: 199 }] }));

    let appendStartedResolve;
    let finishAppend;
    const appendStarted = new Promise((resolve) => { appendStartedResolve = resolve; });
    const ledgerRows = [];
    const ledger = {
        exists: () => false,
        append(rows) {
            ledgerRows.push(...rows);
            appendStartedResolve();
            return new Promise((resolve) => { finishAppend = resolve; });
        },
    };
    const { service } = createService({ ledger, batchSize: 1 });
    let settled = false;
    const importing = service.ingestFile(filePath, SOURCE_DATE).then((result) => {
        settled = true;
        return result;
    });

    await appendStarted;
    await new Promise(setImmediate);
    assert.equal(settled, false, 'import must wait while the ledger append is pending');
    finishAppend();

    const result = await importing;
    assert.equal(settled, true);
    assert.equal(result.newSalesAdded, 1);
    assert.equal(ledgerRows.length, 1);
});

test('ManaPool ledger restore uses 25,000-row transactions by default', async () => {
    const db = fakeDatabase();
    const row = { id: 'sale' };
    const ledger = {
        exists: () => true,
        async replay(onRow) {
            for (let i = 0; i < 25_000; i++) onRow(row);
            return { lines: 25_000, malformed: 0 };
        },
    };
    const { service } = createService({ db, ledger });

    assert.deepEqual(await service.restoreFromLedger(), { restored: 1, malformed: 0 });
    assert.equal(db.transactionCount, 3);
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
    assert.ok(db.executions.includes('DROP INDEX IF EXISTS idx_sales_lookup; DROP INDEX IF EXISTS idx_sales_scryfall;'));
    assert.ok(db.executions.some((sql) => typeof sql === 'string' && sql.includes('CREATE INDEX IF NOT EXISTS idx_sales_scryfall') && sql.includes('CREATE INDEX IF NOT EXISTS idx_sales_lookup')));
});

test('ledger replay defers WAL checkpoints and truncates after a complete restore', async () => {
    const db = fakeDatabase();
    const pragmas = [];
    db.pragma = (sql, options) => {
        pragmas.push([sql, options]);
        if (sql === 'wal_autocheckpoint') return 1000;
        if (sql === 'wal_checkpoint(PASSIVE)') return [{ busy: 0, log: 50, checkpointed: 50 }];
        if (sql === 'wal_checkpoint(TRUNCATE)') return [{ busy: 0, log: 0, checkpointed: 0 }];
        return undefined;
    };
    const ledger = { exists: () => true, async replay() { return { lines: 0, malformed: 0 }; } };
    const { service } = createService({ db, ledger });
    await service.restoreFromLedger();
    assert.deepEqual(pragmas.map(([sql]) => sql), [
        'wal_autocheckpoint',
        'wal_autocheckpoint = 100000',
        'wal_autocheckpoint = 1000',
        'wal_checkpoint(PASSIVE)',
        'wal_checkpoint(TRUNCATE)',
    ]);
    assert.deepEqual(pragmas[0][1], { simple: true });
});

test('ledger replay restores WAL policy without truncating when a reader prevents a full checkpoint', async () => {
    const db = fakeDatabase();
    const pragmas = [];
    const logs = [];
    db.pragma = (sql) => {
        pragmas.push(sql);
        if (sql === 'wal_autocheckpoint') return 1000;
        if (sql === 'wal_checkpoint(PASSIVE)') return [{ busy: 0, log: 100, checkpointed: 80 }];
        return undefined;
    };
    const ledger = { exists: () => true, async replay() { return { lines: 0, malformed: 0 }; } };
    const { service } = createService({ db, ledger, calls: { log: (...args) => logs.push(args) } });
    await service.restoreFromLedger();
    assert.ok(pragmas.includes('wal_autocheckpoint = 1000'));
    assert.ok(pragmas.includes('wal_checkpoint(PASSIVE)'));
    assert.equal(pragmas.includes('wal_checkpoint(TRUNCATE)'), false);
    assert.ok(logs.some(([tag]) => tag === 'LEDGER_WAL'));
});

test('failed ledger replay leaves indexes deferred and a resumable marker', async () => {
    const db = fakeDatabase();
    const pragmas = [];
    db.pragma = (sql) => {
        pragmas.push(sql);
        if (sql === 'wal_autocheckpoint') return 1000;
        if (sql === 'wal_checkpoint(PASSIVE)') return [{ busy: 0, log: 10, checkpointed: 10 }];
        return undefined;
    };
    const ledger = {
        exists: () => true,
        async replay(onRow) { onRow({ id: 'partial' }); throw new Error('ledger stream failed'); },
    };
    const { service } = createService({ db, ledger, batchSize: 1 });

    await assert.rejects(service.restoreFromLedger(), /ledger stream failed/);

    assert.ok(db.executions.includes('DROP INDEX IF EXISTS idx_sales_lookup; DROP INDEX IF EXISTS idx_sales_scryfall;'));
    assert.equal(db.executions.some((sql) => typeof sql === 'string' && sql.includes('CREATE INDEX')), false);
    assert.deepEqual(db.executions.filter((entry) => typeof entry === 'object').map((entry) => entry.syncState), ['pending']);
    assert.ok(pragmas.includes('wal_autocheckpoint = 1000'));
    assert.ok(pragmas.includes('wal_checkpoint(PASSIVE)'));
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

test('ManaPool import fails on ledger errors and retries queued sales before replay', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-manapool-ledger-retry-'));
    const filePath = path.join(directory, 'singles.json');
    t.after(() => {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        fs.rmdirSync(directory);
    });
    fs.writeFileSync(filePath, JSON.stringify({ data: [{ scryfall_id: CARD_ID, price_cents_nm: 199 }] }));

    let fail = true;
    const appended = [];
    const ledger = {
        append(rows, onError) {
            if (fail) onError(new Error('disk full'));
            else appended.push(...rows);
            return Promise.resolve();
        },
    };
    const { service, db } = createService({ ledger, batchSize: 1 });
    await assert.rejects(service.ingestFile(filePath, SOURCE_DATE), /ledger append failed.*disk full/);
    assert.equal(db.outbox.size, 1);
    await assert.rejects(service.recoverLedgerWrites(), /disk full/);
    assert.equal(db.outbox.size, 1);

    fail = false;
    await service.recoverLedgerWrites();
    assert.equal(db.outbox.size, 0);
    assert.equal(appended.length, 1);
    const result = await service.ingestFile(filePath, SOURCE_DATE);
    assert.equal(result.newSalesAdded, 0);
    assert.equal(result.dupesSkipped, 1);
    assert.equal(appended.length, 1);
});

test('public ledger restore holds the import lock', async () => {
    const tags = [];
    const { service } = createService({
        ledger: { exists: () => false },
        calls: { withImportLock(tag, task) { tags.push(tag); return task(); } },
    });
    await service.restoreFromLedger();
    assert.deepEqual(tags, ['manapool_ledger_restore']);
});
