'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabaseManager } = require('../backend/database-manager');

function fakeDb(events, { failSchema = false } = {}) {
    return {
        pragma: (value) => events.push(['pragma', value]),
        exec(sql) {
            events.push(['exec', sql]);
            if (failSchema && sql === 'schema') throw new Error('schema failure');
        },
        prepare(sql) {
            events.push(['prepare', sql]);
            return { get: () => ({ ok: 1 }) };
        },
        close: () => events.push(['close']),
    };
}

function makeManager({ Database, fsSync, restore = async () => false, beforeRestore = async () => {} } = {}) {
    const events = [];
    const stats = {};
    let db = null;
    let generations = 0;
    const DefaultDatabase = class {
        constructor(file) { events.push(['open', file]); return fakeDb(events); }
    };
    const manager = createDatabaseManager({
        Database: Database || DefaultDatabase,
        dbPath: '/data/mtg.db',
        pragmas: ['journal_mode = WAL', 'busy_timeout = 5000'],
        registerFunctions: () => events.push(['functions']),
        schemaSql: 'schema',
        runStructuralMigrations: () => events.push(['structural']),
        migrateAllTables: () => events.push(['migrations']),
        ensureFtsIndex: () => events.push(['fts']),
        getDb: () => db,
        setDb: (value) => { db = value; events.push(['set-db', value ? 'db' : null]); },
        incrementGeneration: () => { generations++; },
        stats,
        log: (...args) => events.push(['log', ...args]),
        auditLog: (...args) => events.push(['audit', ...args]),
        updateUI: () => events.push(['ui']),
        updateCounts: () => events.push(['counts']),
        restoreFromBestAvailableSnapshot: restore,
        beforeRestore,
        fsSync: fsSync || { existsSync: () => false, statSync: () => ({ size: 0 }) },
        removeSidecars: (file) => events.push(['sidecars', file]),
        now: () => 123,
    });
    return { ...manager, events, stats, getDb: () => db, getGenerations: () => generations };
}

test('fresh database applies pragmas and migrations in order before declaring online', async () => {
    const manager = makeManager();
    assert.equal(await manager.initDatabase(), true);
    assert.equal(manager.stats.dbStatus, 'ONLINE (WAL)');
    assert.deepEqual(manager.events.filter(([type]) => ['open', 'pragma', 'functions', 'exec', 'structural', 'migrations', 'fts', 'counts'].includes(type)).map(([type]) => type),
        ['open', 'pragma', 'pragma', 'functions', 'exec', 'structural', 'migrations', 'fts', 'counts']);
    assert.equal(manager.getGenerations(), 1);
});

test('importer open validates initialized schema without running migrations', async () => {
    const manager = makeManager();
    assert.equal(await manager.initDatabase(0, { migrate: false }), true);
    assert.equal(manager.events.some(([type]) => type === 'structural' || type === 'migrations' || type === 'fts'), false);
    assert.ok(manager.events.some(([type, sql]) => type === 'prepare' && sql === 'SELECT 1 FROM cards LIMIT 1'));
});

test('failed open restores a snapshot then retries with a fresh connection', async () => {
    let opens = 0;
    const recoveryOrder = [];
    const manager = makeManager({
        Database: class {
            constructor(file) {
                opens++;
                if (opens === 1) throw new Error('open failure');
                return fakeDb(manager.events);
            }
        },
        beforeRestore: async () => recoveryOrder.push('stop-readers'),
        restore: async (reason) => {
            recoveryOrder.push('restore');
            manager.events.push(['restore', reason]);
            return true;
        },
    });
    assert.equal(await manager.initDatabase(), true);
    assert.equal(opens, 2);
    assert.ok(manager.events.some(([type]) => type === 'restore'));
    assert.deepEqual(recoveryOrder, ['stop-readers', 'restore']);
    assert.equal(manager.getGenerations(), 1);
});

test('failed migration preserves corrupt database, removes sidecars, and retries fresh', async () => {
    let opens = 0;
    const fsEvents = [];
    const manager = makeManager({
        Database: class {
            constructor(file) {
                opens++;
                const db = fakeDb(manager.events);
                if (opens === 1) return fakeDb(manager.events, { failSchema: true });
                return db;
            }
        },
        fsSync: {
            existsSync: () => true,
            renameSync: (...args) => fsEvents.push(['rename', ...args]),
            unlinkSync: (...args) => fsEvents.push(['unlink', ...args]),
            statSync: () => ({ size: 1 }),
        },
    });
    assert.equal(await manager.initDatabase(), true);
    assert.deepEqual(fsEvents, [['rename', '/data/mtg.db', '/data/mtg.db.corrupt.123']]);
    assert.ok(manager.events.some(([type, file]) => type === 'sidecars' && file === '/data/mtg.db'));
    assert.equal(opens, 2);
});

test('recovery-disabled initialization closes the handle and rethrows', async () => {
    const manager = makeManager({
        Database: class { constructor() { throw new Error('broken database'); } },
    });
    await assert.rejects(manager.initDatabase(0, { recover: false }), /broken database/);
    assert.equal(manager.stats.dbStatus, 'RECOVERING');
    assert.equal(manager.events.some(([type]) => type === 'sidecars'), false);
});

test('recovery attempts stop after the bounded retry limit', async () => {
    const manager = makeManager();
    assert.equal(await manager.initDatabase(5), false);
    assert.equal(manager.stats.dbStatus, 'FATAL — see logs');
    assert.equal(manager.events.some(([type]) => type === 'open'), false);
});

test('database size includes live file, WAL, and SHM sidecars', () => {
    const sizes = new Map([['/data/mtg.db', 10], ['/data/mtg.db-wal', 20], ['/data/mtg.db-shm', 3]]);
    const manager = makeManager({
        fsSync: {
            existsSync: (file) => sizes.has(file),
            statSync: (file) => ({ size: sizes.get(file) }),
        },
    });
    assert.equal(manager.dbFileBytes(), 33);
});
