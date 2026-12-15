'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCoalescedSearch } = require('../backend/coalesced-search');

const search = { countSql: 'count', pageSql: 'page', countParams: ['a'], pageParams: ['a', 175] };

function setup(options) {
    const calls = [];
    const read = createCoalescedSearch((query, { signal }) => new Promise((resolve, reject) => {
        const call = { query, signal, resolve, reject };
        calls.push(call);
        signal?.addEventListener('abort', () => reject(new Error('worker cancelled')), { once: true });
    }), options);
    return { read, calls };
}
function tick() { return new Promise((resolve) => setImmediate(resolve)); }

test('identical in-flight searches share one worker request and are not cached afterward', async () => {
    const { read, calls } = setup();
    const a = read(search);
    const b = read({ ...search });
    const c = read({ ...search, countParams: ['b'] });
    await tick();
    assert.equal(calls.length, 2);
    calls[0].resolve({ rows: [1] });
    calls[1].resolve({ rows: [2] });
    assert.deepEqual(await Promise.all([a, b, c]), [{ rows: [1] }, { rows: [1] }, { rows: [2] }]);
    const later = read(search);
    await tick();
    assert.equal(calls.length, 3);
    calls[2].resolve({ rows: [] });
    await later;
});

test('one client can cancel without cancelling another client', async () => {
    const { read, calls } = setup();
    const controller = new AbortController();
    const a = read(search, { signal: controller.signal });
    const b = read(search);
    await tick();
    controller.abort();
    await assert.rejects(a, { name: 'AbortError' });
    assert.equal(calls[0].signal.aborted, false);
    calls[0].resolve('result');
    assert.equal(await b, 'result');
});

test('the last cancelled client cancels the worker and removes the entry', async () => {
    const { read, calls } = setup();
    const first = new AbortController();
    const second = new AbortController();
    const a = read(search, { signal: first.signal });
    const b = read(search, { signal: second.signal });
    await tick();
    first.abort();
    second.abort();
    await Promise.all([assert.rejects(a, { name: 'AbortError' }), assert.rejects(b, { name: 'AbortError' })]);
    assert.equal(calls[0].signal.aborted, true);
    const retry = read(search);
    await tick();
    assert.equal(calls.length, 2);
    calls[1].resolve('new result');
    assert.equal(await retry, 'new result');
});

test('failed and over-capacity searches do not leave stale entries', async () => {
    const { read, calls } = setup({ maxEntries: 1 });
    const a = read(search);
    const b = read({ ...search, countParams: ['b'] });
    await tick();
    assert.equal(calls.length, 2);
    calls.find((call) => call.query.countParams[0] === 'a').reject(new Error('failed'));
    calls.find((call) => call.query.countParams[0] === 'b').resolve('b');
    await assert.rejects(a, /failed/);
    assert.equal(await b, 'b');
    const retry = read(search);
    await tick();
    assert.equal(calls.length, 3);
    calls[2].resolve('a');
    assert.equal(await retry, 'a');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(read(search, { signal: controller.signal }), { name: 'AbortError' });
});
