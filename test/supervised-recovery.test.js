'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { Supervisor } = require('../lib/supervisor');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}
function close(server) {
    return new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}
async function until(check, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        try { const result = await check(); if (result) return result; } catch { /* service may be restarting */ }
        await sleep(50);
    }
    throw Error('Timed out waiting for service');
}

test('supervisor recovers a killed service and reads committed WAL data', { timeout: 45000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-crash-recovery-'));
    const dbPath = path.join(dir, 'cards.db');
    const source = http.createServer((req, res) => { res.writeHead(503); res.end(); });
    const reservation = http.createServer();
    let supervisor, db, writer, output = '', stopped;
    try {
        const sourcePort = await listen(source);
        const port = await listen(reservation);
        await close(reservation);
        const url = 'http://127.0.0.1:' + port;
        const sourceUrl = 'http://127.0.0.1:' + sourcePort;
        const stoppedPromise = new Promise((resolve) => { stopped = resolve; });
        supervisor = new Supervisor(path.join(__dirname, '..', 'server.js'), [], {
            backoffMinMs: 25, backoffMaxMs: 100,
            env: { MTG_SUPERVISED: '1', MTG_HEADLESS: '1', MTG_HOST: '127.0.0.1', PORT: String(port),
                MTG_STORAGE_DIR: path.join(dir, 'data'), MTG_DB_PATH: dbPath, MTG_ADMIN_TOKEN: '', MTG_SCRYFALL_LIVE_SEARCH: '0',
                MTGJSON_API_URL: sourceUrl, MTGJSON_SHA_URL: sourceUrl, MANAPOOL_SINGLES_URL: sourceUrl, SCRYFALL_BULK_LIST_URL: sourceUrl },
            writeLog: (line) => { output = (output + line + '\n').slice(-12000); },
            exit: stopped,
            forkProcess: (file, args, options) => {
                const child = fork(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
                for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-12000); });
                return child;
            },
        });
        async function health() {
            const response = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1000) });
            return response.json();
        }
        supervisor.start();
        await until(async () => (await health()).status === 'ONLINE (WAL)');
        const cardId = '00000000-0000-4000-8000-000000000099';
        db = new Database(dbPath);
        db.pragma('wal_autocheckpoint = 0');
        db.prepare('INSERT INTO cards(scryfall_id, name, type_line, oracle_text, scryfall_synced_at) VALUES (?, ?, ?, ?, ?)')
            .run(cardId, 'Recovery Sentinel', 'Creature', 'Recovery fixture', 1);
        assert.ok(fs.statSync(dbPath + '-wal').size > 0);
        // Kill a separate writer with an open transaction to verify rollback during recovery.
        const uncommittedId = '00000000-0000-4000-8000-000000000098';
        const writerScript = [
            "const Database = require(process.argv[1]); const db = new Database(process.argv[2]);",
            "db.pragma('wal_autocheckpoint = 0'); db.exec('BEGIN IMMEDIATE');",
            "db.prepare('INSERT INTO cards(scryfall_id, name) VALUES (?, ?)').run(process.argv[3], 'Uncommitted Sentinel');",
            "process.send('locked'); setInterval(() => {}, 1000);",
        ].join(' ');
        writer = spawn(process.execPath, ['-e', writerScript, require.resolve('better-sqlite3'), dbPath, uncommittedId],
            { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
        const [locked] = await Promise.race([once(writer, 'message'), once(writer, 'exit').then(() => { throw Error('Writer exited before locking'); })]);
        assert.equal(locked, 'locked');
        const first = supervisor.child;
        assert.ok(first);
        first.kill('SIGKILL');
        const writerExit = once(writer, 'exit');
        writer.kill('SIGKILL');
        await writerExit;
        await until(() => supervisor.child && supervisor.child !== first);
        await until(async () => (await health()).searchReady === true);
        const card = await (await fetch(url + '/api/cards/' + cardId)).json();
        assert.equal(card.data.card.name, 'Recovery Sentinel');
        const search = await (await fetch(url + '/api/search?q=Sentinel')).json();
        assert.equal(search.total_cards, 1);
        assert.equal(search.data[0].scryfall_id, cardId);
        assert.equal(db.prepare('SELECT 1 FROM cards WHERE scryfall_id = ?').get(uncommittedId), undefined);
        assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
        supervisor.requestShutdown('SIGTERM');
        assert.equal(await stoppedPromise, 0);
    } catch (error) {
        throw new Error(error.message + '\nService output:\n' + output, { cause: error });
    } finally {
        if (writer && writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
        if (supervisor && !supervisor.intentionalShutdown) supervisor.requestShutdown('SIGTERM');
        if (supervisor?.child) {
            const deadline = Date.now() + 8000;
            while (supervisor.child && Date.now() < deadline) await sleep(50);
            if (supervisor.child) supervisor.kill('SIGKILL');
        }
        db?.close();
        if (source.listening) await close(source);
        if (reservation.listening) await close(reservation);
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(dir).startsWith('mtgdb-crash-recovery-'));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
