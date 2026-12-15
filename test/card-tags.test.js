'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardTagUpserter } = require('../backend/card-tags');

function fakeDb({ fail = false } = {}) {
    const writes = [];
    let prepares = 0;
    let transactions = 0;
    return {
        writes,
        get prepares() { return prepares; },
        get transactions() { return transactions; },
        prepare(sql) {
            prepares++;
            assert.match(sql, /INSERT INTO card_tags/);
            return {
                run(...args) {
                    if (fail) throw new Error('write failed');
                    writes.push(args);
                },
            };
        },
        transaction(callback) {
            transactions++;
            return (...args) => callback(...args);
        },
    };
}

test('card tag statements and transaction wrappers are cached per database handle', () => {
    let db = fakeDb();
    const first = db;
    let getDbCalls = 0;
    const upsert = createCardTagUpserter({ getDb: () => { getDbCalls++; return db; }, log() {} });

    upsert('card-1', ['keyword:flying', 'settype:core'], 'metadata');
    upsert('card-2', ['full_art'], 'metadata');

    assert.equal(first.prepares, 1);
    assert.equal(first.transactions, 1);
    assert.deepEqual(first.writes, [
        ['card-1', 'keyword:flying', 'metadata'],
        ['card-1', 'settype:core', 'metadata'],
        ['card-2', 'full_art', 'metadata'],
    ]);

    db = fakeDb();
    upsert('card-3', ['digital'], 'metadata');
    assert.equal(db.prepares, 1);
    assert.equal(db.transactions, 1);
    assert.deepEqual(db.writes, [['card-3', 'digital', 'metadata']]);

    const callsBeforeEmpty = getDbCalls;
    upsert('card-4', [], 'metadata');
    assert.equal(getDbCalls, callsBeforeEmpty);
});

test('card tag write failures remain logged and contained', () => {
    const logs = [];
    const upsert = createCardTagUpserter({
        getDb: () => fakeDb({ fail: true }),
        log: (...args) => logs.push(args),
    });

    assert.doesNotThrow(() => upsert('card-1', ['keyword:flying'], 'metadata'));
    assert.deepEqual(logs, [['TAGS_ERR', 'Failed to upsert tags for card-1: write failed']]);
});
