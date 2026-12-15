'use strict';

const { Worker } = require('node:worker_threads');

function createSnapshotRestorer({ workerPath, WorkerClass = Worker }) {
    const workers = new Set();
    let closed = false;

    function restore(snapshotPath, dbPath) {
        if (closed) return Promise.reject(new Error('Snapshot restorer is closed'));
        let worker;
        try { worker = new WorkerClass(workerPath, { workerData: { snapshotPath, dbPath } }); }
        catch (error) { return Promise.reject(error); }
        workers.add(worker);

        return new Promise((resolve, reject) => {
            let message = null;
            let workerError = null;
            worker.once('message', (result) => { message = result; });
            worker.once('error', (error) => { workerError = error; });
            worker.once('exit', (code) => {
                workers.delete(worker);
                if (workerError) reject(workerError);
                else if (code !== 0) reject(new Error(`Snapshot restore worker exited with code ${code}`));
                else if (message?.error) reject(new Error(message.error));
                else if (!message?.integrity?.ok) reject(new Error('Snapshot restore worker returned no integrity result'));
                else resolve(message.integrity);
            });
        });
    }

    async function close() {
        closed = true;
        await Promise.allSettled([...workers].map((worker) => worker.terminate()));
    }

    return { restore, close };
}

module.exports = { createSnapshotRestorer };
