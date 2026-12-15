'use strict';

const { Worker } = require('node:worker_threads');

function createWorkerTask({ workerPath, dbPath, label = 'Database task', WorkerClass = Worker }) {
    let active = null;
    let closed = false;

    function run() {
        if (closed) return Promise.reject(new Error(label + ' is closed'));
        if (active) return active.promise;

        let worker;
        try { worker = new WorkerClass(workerPath, { workerData: { dbPath } }); }
        catch (error) { return Promise.reject(error); }

        let resolvePromise;
        let rejectPromise;
        const task = {
            worker,
            settled: false,
            termination: null,
            promise: new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; }),
        };
        task.finish = (error, result) => {
            if (task.settled) return;
            task.settled = true;
            if (active === task) active = null;
            try { task.termination = Promise.resolve(worker.terminate()).catch(() => {}); }
            catch { task.termination = Promise.resolve(); }
            if (error) rejectPromise(error);
            else resolvePromise(result);
        };
        active = task;

        worker.once('message', (message) => {
            if (message.error) task.finish(new Error(message.error));
            else task.finish(null, message);
        });
        worker.once('error', (error) => task.finish(error));
        worker.once('exit', (code) => {
            if (!task.settled) task.finish(new Error(label + ' worker exited with code ' + code + ' before completing'));
        });
        return task.promise;
    }

    function cancel() {
        if (!active) return Promise.resolve();
        const task = active;
        task.finish(new Error(label + ' was cancelled'));
        return task.termination;
    }

    async function close() {
        closed = true;
        await cancel();
    }

    return { run, cancel, close };
}

module.exports = { createWorkerTask };
