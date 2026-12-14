'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRestartingWorker } = require('../backend/restarting-worker');

function fakeEnvironment({ failFirst = false, onPostMessage = null } = {}) {
    const workers = [];
    const timers = [];
    let spawnAttempts = 0;
    class FakeWorker extends EventEmitter {
        constructor(workerPath, options) {
            super();
            if (failFirst && spawnAttempts++ === 0) throw new Error('spawn failed');
            this.workerPath = workerPath;
            this.options = options;
            this.messages = [];
            this.threadId = workers.length + 1;
            this.terminated = false;
            workers.push(this);
        }
        postMessage(message) {
            this.messages.push(message);
            onPostMessage?.(this, message);
        }
        terminate() {
            this.terminated = true;
            this.exit(1);
            return Promise.resolve(1);
        }
        exit(code) {
            this.threadId = -1;
            this.emit('exit', code);
        }
    }
    function setTimer(callback, delay) {
        const timer = { callback, delay, cancelled: false, unref() {} };
        timers.push(timer);
        return timer;
    }
    function clearTimer(timer) { if (timer) timer.cancelled = true; }
    function runNextTimer() {
        const timer = timers.find((candidate) => !candidate.cancelled);
        assert.ok(timer, 'expected a scheduled timer');
        timer.cancelled = true;
        timer.callback();
        return timer.delay;
    }
    return { workers, timers, WorkerClass: FakeWorker, setTimer, clearTimer, runNextTimer };
}

test('worker restarts with backoff and resets after a ready message', async () => {
    const environment = fakeEnvironment();
    const worker = createRestartingWorker({
        workerPath: 'ingest.js',
        WorkerClass: environment.WorkerClass,
        setTimer: environment.setTimer,
        clearTimer: environment.clearTimer,
        onExit: () => {},
    });
    worker.start();
    environment.workers[0].exit(1);
    assert.equal(environment.runNextTimer(), 1000);
    environment.workers[1].exit(1);
    assert.equal(environment.runNextTimer(), 2000);
    environment.workers[2].emit('message', { type: 'ready' });
    environment.workers[2].exit(1);
    assert.equal(environment.runNextTimer(), 1000);
    assert.equal(environment.workers.length, 4);
    environment.workers[3].exit(1);
    await worker.stop();
});

test('worker retries constructor failures and forwards messages', async () => {
    const environment = fakeEnvironment({ failFirst: true });
    const errors = [];
    const worker = createRestartingWorker({
        workerPath: 'ingest.js',
        options: { env: { TEST_MODE: '1' } },
        WorkerClass: environment.WorkerClass,
        setTimer: environment.setTimer,
        clearTimer: environment.clearTimer,
        onError: (error) => errors.push(error.message),
    });
    assert.equal(worker.start(), false);
    assert.deepEqual(errors, ['spawn failed']);
    assert.equal(environment.runNextTimer(), 1000);
    assert.equal(worker.postMessage({ type: 'action', action: 'scryfall' }), true);
    assert.deepEqual(environment.workers[0].messages, [{ type: 'action', action: 'scryfall' }]);
    assert.deepEqual(environment.workers[0].options, { env: { TEST_MODE: '1' } });
    environment.workers[0].exit(1);
    await worker.stop();
});

test('graceful stop sends shutdown and cancels restart scheduling', async () => {
    const environment = fakeEnvironment({
        onPostMessage: (current, message) => {
            if (message.type === 'shutdown') queueMicrotask(() => current.exit(0));
        },
    });
    const worker = createRestartingWorker({
        workerPath: 'ingest.js',
        WorkerClass: environment.WorkerClass,
        setTimer: environment.setTimer,
        clearTimer: environment.clearTimer,
    });
    worker.start();
    await worker.stop({ message: { type: 'shutdown' }, timeoutMs: 50 });
    assert.deepEqual(environment.workers[0].messages, [{ type: 'shutdown' }]);
    assert.equal(environment.workers[0].terminated, false);
    assert.equal(worker.hasWorker, false);
    assert.equal(worker.shouldRun, false);
});
