'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogRing } = require('../backend/log-ring');

test('log ring assigns monotonically increasing ids and timestamps', () => {
    let now = 40;
    const ring = createLogRing({ now: () => now++ });
    assert.deepEqual(ring.push({ msg: 'first' }), { id: 1, ts: 40, msg: 'first' });
    assert.deepEqual(ring.push({ msg: 'second' }), { id: 2, ts: 41, msg: 'second' });
    assert.equal(ring.seq, 2);
});

test('log ring retains recent entries in chronological order after repeated wraparound', () => {
    const ring = createLogRing({ capacity: 3, now: () => 10 });
    for (let i = 1; i <= 8; i++) ring.push({ msg: String(i) });
    assert.deepEqual(ring.since(null).map((entry) => entry.id), [6, 7, 8]);
    assert.deepEqual(ring.since(6).map((entry) => entry.id), [7, 8]);
    assert.deepEqual(ring.since(8), []);
});

test('log ring preserves full-buffer behavior for absent and invalid cursors', () => {
    const ring = createLogRing({ capacity: 2 });
    ring.push({ msg: 'a' });
    ring.push({ msg: 'b' });
    assert.deepEqual(ring.since(undefined).map((entry) => entry.id), [1, 2]);
    assert.deepEqual(ring.since(Number.NaN).map((entry) => entry.id), [1, 2]);
    assert.deepEqual(ring.since(-1).map((entry) => entry.id), [1, 2]);
});

test('log ring enforces a minimum capacity of one', () => {
    const ring = createLogRing({ capacity: 0 });
    ring.push({ msg: 'a' });
    ring.push({ msg: 'b' });
    assert.deepEqual(ring.since(null).map((entry) => entry.id), [2]);
});
test('log ring owns IDs and handles cursors before and after the retained range', () => {
    const ring = createLogRing({ capacity: 3 });
    for (let i = 0; i < 5; i++) ring.push({ id: 99, ts: -1, msg: String(i) });
    assert.deepEqual(ring.since(0).map((row) => row.id), [3, 4, 5]);
    assert.deepEqual(ring.since(3).map((row) => row.id), [4, 5]);
    assert.deepEqual(ring.since(99), []);
    assert.ok(ring.since(null).every((row) => row.ts !== -1));
});
