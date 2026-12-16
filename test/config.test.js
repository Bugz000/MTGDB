'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../lib/config');

const GIGABYTE = 1024 * 1024 * 1024;

test('configuration defaults preserve the project paths and runtime limits', () => {
    const rootDir = path.resolve('mtgdb-config-fixture');
    const config = loadConfig({ rootDir, env: {} });

    assert.equal(config.PORT, 3000);
    assert.equal(config.BIND_HOST, undefined);
    assert.equal(config.ROOT_DIR, rootDir);
    assert.equal(config.DB_PATH, path.join(rootDir, 'cache', 'cards.db'));
    assert.equal(config.MANAPOOL_LEDGER_PATH, path.join(rootDir, 'backup', 'ManaPool', 'all_sales_ledger.jsonl'));
    assert.equal(config.PUBLIC_DIR, path.join(rootDir, 'public'));
    assert.equal(config.MTGJSON_BATCH_SIZE, 10000);
    assert.equal(config.MANAPOOL_BATCH_SIZE, 25_000);
    assert.equal(config.SCRYFALL_API_MAX_CONCURRENT, 4);
    assert.equal(loadConfig({ rootDir, env: { MTGJSON_BATCH_SIZE: '5000' } }).MTGJSON_BATCH_SIZE, 5000);
    assert.equal(loadConfig({ rootDir, env: { MTGJSON_BATCH_SIZE: '10001' } }).MTGJSON_BATCH_SIZE, 10000);
    assert.equal(config.DISK_BUDGET_GB, 50);
    assert.equal(config.DISK_BUDGET_TOTAL_BYTES, 50 * GIGABYTE);
    assert.equal(config.DISK_BUDGET_CACHE_PERCENT, 0.8);
});

test('configuration applies environment overrides and derives the split disk budget', () => {
    const rootDir = path.resolve('mtgdb-config-override');
    const config = loadConfig({
        rootDir,
        env: { PORT: '8787', MTG_HOST: '127.0.0.1', DISK_BUDGET_GB: '12', DISK_BUDGET_CACHE_PERCENT: '0.25' },
    });

    assert.equal(config.PORT, '8787');
    assert.equal(config.BIND_HOST, '127.0.0.1');
    assert.equal(config.DISK_BUDGET_GB, '12');
    assert.equal(config.DISK_BUDGET_TOTAL_BYTES, 12 * GIGABYTE);
    assert.equal(config.DISK_BUDGET_CACHE_BYTES, 3 * GIGABYTE);
    assert.equal(config.DISK_BUDGET_ARCHIVE_BYTES, 9 * GIGABYTE);
});

test('storage can move to a data volume without relocating frontend assets', () => {
    const rootDir = path.resolve('mtgdb-config-app');
    const storageDir = path.resolve('mtgdb-config-data');
    const config = loadConfig({ rootDir, env: { MTG_STORAGE_DIR: storageDir } });

    assert.equal(config.ROOT_DIR, rootDir);
    assert.equal(config.STORAGE_DIR, storageDir);
    assert.equal(config.DB_PATH, path.join(storageDir, 'cache', 'cards.db'));
    assert.equal(config.BACKUP_DIR, path.join(storageDir, 'backup'));
    assert.equal(config.PUBLIC_DIR, path.join(rootDir, 'public'));
});

test('configuration clamps cache percentages to the supported range', () => {
    const rootDir = path.resolve('mtgdb-config-clamped');

    assert.equal(loadConfig({ rootDir, env: { DISK_BUDGET_CACHE_PERCENT: '1.5' } }).DISK_BUDGET_CACHE_PERCENT, 1);
    assert.equal(loadConfig({ rootDir, env: { DISK_BUDGET_CACHE_PERCENT: '-0.2' } }).DISK_BUDGET_CACHE_PERCENT, 0);
});

test('server imports only values exported by the configuration module', () => {
    const serverPath = path.join(__dirname, '..', 'server.js');
    const source = fs.readFileSync(serverPath, 'utf8');
    const match = source.match(/const \{\s*(PORT,[\s\S]*?)\} = require\('\.\/lib\/config'\);/);
    assert.ok(match, 'server config import should be present');
    const names = match[1].split(',').map((name) => name.trim()).filter(Boolean);
    const config = loadConfig({ rootDir: path.dirname(serverPath), env: {} });
    for (const name of names) assert.ok(Object.hasOwn(config, name), `config should export ${name}`);
});

test('source mirror URLs can be configured independently', () => {
    const config = loadConfig({ env: {
        MTGJSON_API_URL: 'http://localhost/printings',
        MTGJSON_SHA_URL: 'http://localhost/sha',
        MANAPOOL_SINGLES_URL: 'http://localhost/singles',
        SCRYFALL_BULK_LIST_URL: 'http://localhost/listing',
    } });
    assert.equal(config.MTGJSON_API, 'http://localhost/printings');
    assert.equal(config.MTGJSON_SHA_API, 'http://localhost/sha');
    assert.equal(config.MANAPOOL_SINGLES_GZ, 'http://localhost/singles');
    assert.equal(config.SCRYFALL_BULK_LIST_API, 'http://localhost/listing');
});

test('the SQLite file can use a separate volume from archives and images', () => {
    const rootDir = path.resolve('mtgdb-config-app');
    const storageDir = path.resolve('mtgdb-config-share');
    const dbPath = path.resolve('mtgdb-config-local', 'custom.db');
    const config = loadConfig({ rootDir, env: { MTG_STORAGE_DIR: storageDir, MTG_DB_PATH: dbPath } });
    assert.equal(config.DB_PATH, dbPath);
    assert.equal(config.CACHE_DIR, path.join(storageDir, 'cache'));
    assert.equal(config.BACKUP_DIR, path.join(storageDir, 'backup'));
});
