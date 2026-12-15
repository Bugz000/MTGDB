'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readDumpSales } = require('../backend/card-dump');

test('dump sales use the fast all path when cancellation is unavailable', () => {
    const statement = { all: (id) => [{ id }], iterate: () => { throw new Error('unexpected iteration'); } };
    assert.deepEqual(readDumpSales(statement, 'card'), [{ id: 'card' }]);
});

test('cancellation closes the sales iterator without materializing the entire history', () => {
    let yielded = 0, closed = false;
    const statement = {
        *iterate(id) {
            try {
                for (let i = 0; i < 10000; i++) { yielded++; yield { id, i }; }
            } finally { closed = true; }
        },
    };
    assert.equal(readDumpSales(statement, 'card', () => yielded >= 300), null);
    assert.equal(closed, true);
    assert.ok(yielded <= 513);
});

test('uncancelled dump iteration preserves row order and checks at completion', () => {
    const statement = { *iterate(id) { yield { id, n: 2 }; yield { id, n: 1 }; } };
    assert.deepEqual(readDumpSales(statement, 'card', () => false), [{ id: 'card', n: 2 }, { id: 'card', n: 1 }]);
    let checks = 0;
    assert.equal(readDumpSales(statement, 'card', () => ++checks === 2), null);
});
