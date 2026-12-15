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
                if (opens === 1) throw Object.assign(new Error('corrupt database'), { code: 'SQLITE_CORRUPT' });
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

test('a migration failure leaves the database untouched', async () => {
    let opens = 0;
    const fsEvents = [];
    let restores = 0;
    const manager = makeManager({
        Database: class {
            constructor() { opens++; return fakeDb(manager.events, { failSchema: true }); }
        },
        restore: async () => { restores++; return true; },
        fsSync: {
            existsSync: () => true,
            renameSync: (...args) => fsEvents.push(args),
            unlinkSync: (...args) => fsEvents.push(args),
        },
    });
    assert.equal(await manager.initDatabase(), false);
    assert.equal(manager.stats.dbStatus, 'FATAL — see logs');
    assert.equal(opens, 1);
    assert.equal(restores, 0);
    assert.deepEqual(fsEvents, []);
});

test('busy and permission failures never trigger recovery', async () => {
    for (const code of ['SQLITE_BUSY', 'SQLITE_CANTOPEN', 'EACCES', 'SQLITE_IOERR']) {
        let restores = 0;
        const manager = makeManager({
            Database: class { constructor() { throw Object.assign(new Error(code), { code }); } },
            restore: async () => { restores++; return true; },
        });
        assert.equal(await manager.initDatabase(), false);
        assert.equal(restores, 0);
        assert.equal(manager.events.some(([type]) => type === 'sidecars'), false);
    }
});

test('corruption is preserved before trying a snapshot', async () => {
    const files = new Map([['/data/mtg.db', 'db'], ['/data/mtg.db-wal', 'wal']]);
    let opens = 0;
    const manager = makeManager({
        Database: class {
            constructor() {
                if (++opens === 1) throw Object.assign(new Error('corrupt'), { code: 'SQLITE_NOTADB' });
                return fakeDb(manager.events);
            }
        },
        fsSync: {
            existsSync: (file) => files.has(file),
            renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
        },
        restore: async () => {
            assert.equal(files.has('/data/mtg.db'), false);
            assert.equal(files.get('/data/mtg.db.corrupt.123'), 'db');
            assert.equal(files.get('/data/mtg.db.corrupt.123-wal'), 'wal');
            return true;
        },
    });
    assert.equal(await manager.initDatabase(), true);
});

test('a preservation failure stops recovery without deleting the original', async () => {
    const files = new Map([['/data/mtg.db', 'db'], ['/data/mtg.db-wal', 'wal']]);
    let restores = 0;
    const manager = makeManager({
        Database: class { constructor() { throw Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' }); } },
        fsSync: {
            existsSync: (file) => files.has(file),
            renameSync(from, to) {
                if (from.endsWith('-wal')) throw new Error('denied');
                files.set(to, files.get(from)); files.delete(from);
            },
        },
        restore: async () => { restores++; return true; },
    });
    assert.equal(await manager.initDatabase(), false);
    assert.equal(restores, 0);
    assert.deepEqual([...files].sort(), [['/data/mtg.db', 'db'], ['/data/mtg.db-wal', 'wal']]);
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
