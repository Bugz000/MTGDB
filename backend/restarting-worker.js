'use strict';

const { Worker } = require('node:worker_threads');

function createRestartingWorker({
    workerPath,
    options = {},
    WorkerClass = Worker,
    minRestartDelayMs = 1000,
    maxRestartDelayMs = 30_000,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    onMessage,
    onError,
    onExit,
}) {
    let worker = null;
    let restartTimer = null;
    let restartDelayMs = minRestartDelayMs;
    let shouldRun = false;

    function report(callback, ...args) {
        try { callback?.(...args); } catch (error) { /* observers cannot break worker recovery */ }
    }

    function scheduleRestart() {
        if (!shouldRun || restartTimer) return;
        const delay = restartDelayMs;
        restartDelayMs = Math.min(maxRestartDelayMs, restartDelayMs * 2);
        restartTimer = setTimer(() => {
            restartTimer = null;
            spawn();
        }, delay);
        restartTimer?.unref?.();
    }

    function spawn() {
        if (!shouldRun || worker) return false;
        let current;
        try {
            current = new WorkerClass(workerPath, options);
        } catch (error) {
            report(onError, error);
            scheduleRestart();
            return false;
        }
        worker = current;
        current.on('message', (message) => {
            if (worker !== current) return;
            if (message && message.type === 'ready') restartDelayMs = minRestartDelayMs;
            report(onMessage, message);
        });
        current.on('error', (error) => {
            if (worker === current) report(onError, error);
        });
        current.on('exit', (code) => {
            if (worker !== current) return;
            worker = null;
            report(onExit, code);
            scheduleRestart();
        });
        return true;
    }

    function start() {
        shouldRun = true;
        if (restartTimer) {
            clearTimer(restartTimer);
            restartTimer = null;
        }
        return spawn();
    }

    function postMessage(message) {
        if (!worker) return false;
        try {
            worker.postMessage(message);
            return true;
        } catch (error) {
            report(onError, error);
            return false;
        }
    }

    async function stop({ message = null, timeoutMs = 2000 } = {}) {
        shouldRun = false;
        if (restartTimer) {
            clearTimer(restartTimer);
            restartTimer = null;
        }
        const current = worker;
        worker = null;
        if (!current) return;

        const exited = new Promise((resolve) => current.once('exit', resolve));
        if (message) {
            try { current.postMessage(message); } catch (error) { report(onError, error); }
        }
        let timeout = null;
        await Promise.race([
            exited,
            new Promise((resolve) => { timeout = setTimer(resolve, timeoutMs); }),
        ]);
        if (timeout) clearTimer(timeout);
        if (current.threadId !== -1) await current.terminate();
    }

    return {
        start,
        postMessage,
        stop,
        get hasWorker() { return worker !== null; },
        get shouldRun() { return shouldRun; },
    };
}

module.exports = { createRestartingWorker };
