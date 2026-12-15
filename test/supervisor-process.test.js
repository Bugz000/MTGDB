'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Supervisor } = require('../backend/supervisor');

test('supervisor requests a real child to shut down through IPC', { timeout: 10000 }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mtg-supervisor-'));
    const worker = path.join(dir, 'worker.js');
    const marker = path.join(dir, 'stopped');
    await fs.writeFile(worker, [
        "const fs = require('node:fs');",
        "process.on('message', (m) => { if (m.type === 'shutdown') { fs.writeFileSync(process.env.MARKER, m.signal); process.exit(0); } });",
        "process.send({ type: 'ready' });",
    ].join('\n'));
    let child, ready, exited;
    const readyPromise = new Promise((resolve) => { ready = resolve; });
    const exitPromise = new Promise((resolve) => { exited = resolve; });
    t.after(async () => {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await fs.rm(dir, { recursive: true, force: true });
    });
    const supervisor = new Supervisor(worker, [], {
        env: { MARKER: marker },
        writeLog: () => {},
        exit: exited,
        forkProcess: (...args) => {
            child = fork(...args);
            child.on('message', (message) => { if (message.type === 'ready') ready(); });
            return child;
        },
    });
    supervisor.start();
    await readyPromise;
    supervisor.requestShutdown('SIGTERM');
    assert.equal(await exitPromise, 0);
    assert.equal(await fs.readFile(marker, 'utf8'), 'SIGTERM');
    assert.equal(supervisor.child, null);
});
