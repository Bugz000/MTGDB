'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStatementCache } = require('../backend/statement-cache');

function createDb() {
    const prepared = new Map();
    let prepareCalls = 0;
    return {
        prepare(sql) {
            prepareCalls++;
            const statement = { sql, preparedAt: prepareCalls };
            prepared.set(sql, statement);
            return statement;
        },
        prepared,
        get prepareCalls() { return prepareCalls; },
    };
}

test('statement cache prepares each SQL string once per connection', () => {
    const cache = createStatementCache();
    const db = createDb();
    const first = cache(db, 'SELECT * FROM cards WHERE scryfall_id = ?');
    const second = cache(db, 'SELECT * FROM cards WHERE scryfall_id = ?');
    assert.strictEqual(first, second);
    assert.equal(db.prepareCalls, 1);
});

test('statement cache keeps different SQL strings separate', () => {
    const cache = createStatementCache();
    const db = createDb();
    assert.notStrictEqual(cache(db, 'SELECT 1'), cache(db, 'SELECT 2'));
    assert.equal(db.prepareCalls, 2);
});

test('statement cache scopes statements to each database connection', () => {
    const cache = createStatementCache();
    const firstDb = createDb();
    const secondDb = createDb();
    assert.notStrictEqual(cache(firstDb, 'SELECT 1'), cache(secondDb, 'SELECT 1'));
    assert.equal(firstDb.prepareCalls, 1);
    assert.equal(secondDb.prepareCalls, 1);
});
test('statement cache refreshes recent entries and evicts the least-recently used SQL', () => {
    const cache = createStatementCache({ maxEntries: 2 });
    const db = createDb();
    cache(db, 'SELECT 1');
    const second = cache(db, 'SELECT 2');
    cache(db, 'SELECT 1');
    cache(db, 'SELECT 3');
    const secondAgain = cache(db, 'SELECT 2');
    assert.notStrictEqual(secondAgain, second);
    assert.equal(db.prepareCalls, 4);
});
