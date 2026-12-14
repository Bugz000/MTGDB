'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransferMonitor } = require('../backend/transfer-monitor');

const formatBytes = (bytes) => `${bytes}B`;

test('transfer monitor reports initial and updated progress without forced redraws', () => {
    let changes = 0;
    const monitor = createTransferMonitor({ formatBytes, onChange: () => changes++ });
    const progress = monitor.begin('bulk', 'Bulk download');
    assert.deepEqual([...monitor.entries()], [['bulk', { name: 'Bulk download', percent: 0, bytes: 0, totalBytes: 0, detail: 'Connecting...' }]]);
    progress(25, 100);
    assert.equal([...monitor.entries()][0][1].detail, '25B / 100B');
    assert.equal([...monitor.entries()][0][1].percent, 25);
    assert.equal(changes, 1);
    monitor.end('bulk');
    assert.equal(changes, 2);
});

test('live redraw updates notify observers and progress is clamped', () => {
    let changes = 0;
    const monitor = createTransferMonitor({ formatBytes, onChange: () => changes++ });
    const progress = monitor.begin('image', 'Card image', { liveRedraw: true });
    progress(120, 100);
    assert.equal([...monitor.entries()][0][1].percent, 100);
    assert.equal(changes, 2);
});

test('run always removes the transfer after success or failure', async () => {
    const monitor = createTransferMonitor({ formatBytes });
    assert.equal(await monitor.run('ok', 'OK', async (progress) => { progress(1, 2); return 'done'; }), 'done');
    assert.equal(monitor.has('ok'), false);
    await assert.rejects(monitor.run('fail', 'Fail', async () => { throw new Error('network'); }), /network/);
    assert.equal(monitor.has('fail'), false);
    assert.equal(monitor.size, 0);
});

test('observer errors cannot interrupt transfer progress or cleanup', async () => {
    const monitor = createTransferMonitor({ formatBytes, onChange: () => { throw new Error('UI'); } });
    await assert.doesNotReject(monitor.run('safe', 'Safe', async (progress) => { progress(1, 1); }));
    assert.equal(monitor.size, 0);
});