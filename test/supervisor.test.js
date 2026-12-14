'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Supervisor } = require('../backend/supervisor');

function harness(options = {}) {
    const children = [];
    const timeouts = [];
    const intervals = [];
    const logs = [];
    const exits = [];
    let now = 1_000;
    const timers = {
        setTimer(fn, delay) {
            const timer = { fn, delay, unref() { this.unrefed = true; } };
            timeouts.push(timer);
            return timer;
        },
        clearTimer(timer) { timer.cleared = true; },
        setRepeatingTimer(fn, delay) { const timer = { fn, delay }; intervals.push(timer); return timer; },
        clearRepeatingTimer(timer) { timer.cleared = true; },
    };
    const supervisor = new Supervisor('server.js', [], {
        backoffMinMs: 10,
        backoffMaxMs: 40,
        heartbeatTimeoutMs: 100,
        bootGraceMs: 1000,
        pollMs: 50,
        forceKillAfterMs: 500,
        forkProcess: () => { const child = new EventEmitter(); child.pid = children.length + 1; child.signals = []; child.kill = (signal) => child.signals.push(signal); children.push(child); return child; },
        processEnv: { EXISTING: 'yes' },
        env: { MTG_SUPERVISED: '1' },
        writeLog: (line) => logs.push(line),
        now: () => now,
        ...timers,
        exit: (code) => exits.push(code),
        ...options,
    });
    return { supervisor, children, timeouts, intervals, logs, exits, advance: (ms) => { now += ms; } };
}

test('supervisor launches with merged environment and retries with ready-reset backoff', () => {
    const state = harness();
    const forkCalls = [];
    state.supervisor.forkProcess = (...args) => {
        forkCalls.push(args);
        const child = new EventEmitter();
        child.pid = forkCalls.length;
        child.signals = [];
        child.kill = (signal) => child.signals.push(signal);
        state.children.push(child);
        return child;
    };
    state.supervisor.start();
    assert.deepEqual(forkCalls[0][2].env, { EXISTING: 'yes', MTG_SUPERVISED: '1' });
    assert.deepEqual(forkCalls[0][2].stdio, ['inherit', 'inherit', 'inherit', 'ipc']);
    state.children[0].emit('exit', 1, null);
    assert.equal(state.timeouts[0].delay, 10);
    state.timeouts[0].fn();
    assert.equal(state.children.length, 2);
    state.children[1].emit('message', { type: 'ready' });
    state.children[1].emit('exit', 1, null);
    assert.equal(state.timeouts[1].delay, 10);
});

test('watchdog kills a worker that misses its heartbeat deadline after boot grace', () => {
    const state = harness();
    state.supervisor.start();
    const watchdog = state.intervals[0];
    state.advance(2_000);
    watchdog.fn();
    assert.deepEqual(state.children[0].signals, ['SIGKILL']);
    assert.match(state.logs.join('\n'), /assuming HANG/);
});

test('intentional shutdown forwards the signal, clears its force timer, and exits cleanly', () => {
    const state = harness();
    state.supervisor.start();
    const child = state.children[0];
    state.supervisor.requestShutdown('SIGTERM');
    assert.deepEqual(child.signals, ['SIGTERM']);
    const forceTimer = state.timeouts[0];
    child.emit('exit', 0, null);
    assert.deepEqual(state.exits, [0]);
    assert.equal(forceTimer.cleared, true);
});

test('supervisor retries a synchronous fork failure with bounded backoff', () => {
    const state = harness();
    let attempts = 0;
    state.supervisor.forkProcess = () => {
        attempts++;
        if (attempts === 1) throw new Error('fork failed');
        const child = new EventEmitter();
        child.pid = 9;
        child.kill = () => {};
        state.children.push(child);
        return child;
    };
    state.supervisor.spawn();
    assert.equal(state.timeouts[0].delay, 10);
    assert.equal(state.timeouts[0].unrefed, true);
    state.timeouts[0].fn();
    assert.equal(attempts, 2);
    assert.equal(state.supervisor.restartCount, 1);
});