'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { waitForDatabase } = require('../backend/startup-retry');

test('startup retries with bounded backoff and stops after success', async () => {
    let attempts = 0;
    const waits = [];
    const errors = [];
    const ready = await waitForDatabase({
        initialize: async () => { attempts++; if (attempts === 2) throw new Error('locked'); return attempts === 5; },
        isStopping: () => false,
        wait: async (delay) => { waits.push(delay); },
        onRetry: ({ error }) => errors.push(error?.message || null),
        initialDelayMs: 10, maxDelayMs: 25,
    });
    assert.equal(ready, true);
    assert.deepEqual(waits, [10, 20, 25, 25]);
    assert.deepEqual(errors, [null, 'locked', null, null]);
});

test('shutdown prevents another attempt or service startup', async () => {
    let stopping = false;
    let attempts = 0;
    assert.equal(await waitForDatabase({
        initialize: async () => { attempts++; return false; },
        isStopping: () => stopping,
        wait: async () => { stopping = true; },
    }), false);
    assert.equal(attempts, 1);
    stopping = false;
    assert.equal(await waitForDatabase({
        initialize: async () => { stopping = true; return true; },
        isStopping: () => stopping, wait: async () => assert.fail('unexpected wait'),
    }), false);
});
