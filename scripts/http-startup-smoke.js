'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function reservePort() {
    const server = http.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    return port;
}

async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
    if (child.connected) {
        try { child.send({ type: 'shutdown', signal: 'smoke complete' }, (error) => { if (error) child.kill('SIGKILL'); }); }
        catch { child.kill('SIGKILL'); }
    } else child.kill('SIGKILL');
    let timeout;
    const stopped = await Promise.race([exited, new Promise((resolve) => { timeout = setTimeout(() => resolve(false), 12000); })]);
    clearTimeout(timeout);
    if (!stopped) child.kill('SIGKILL');
    assert.equal(stopped, true, 'isolated HTTP smoke process should exit gracefully');
}

async function main() {
    const repoRoot = path.resolve(__dirname, '..');
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-http-smoke-'));
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.join(repoRoot, 'server.js')], {
        cwd: repoRoot,
        env: { ...process.env, MTG_HEADLESS: '1', MTG_SUPERVISED: '0', MTG_HOST: '127.0.0.1',
            MTG_STORAGE_DIR: storageDir, MTG_DB_PATH: path.join(storageDir, 'cards.db'), MTG_ADMIN_TOKEN: '', PORT: String(port),
            MTGJSON_API_URL: 'http://127.0.0.1:1/offline', MTGJSON_SHA_URL: 'http://127.0.0.1:1/offline',
            MANAPOOL_SINGLES_URL: 'http://127.0.0.1:1/offline', SCRYFALL_BULK_LIST_URL: 'http://127.0.0.1:1/offline',
            MTG_CARD_BACK_PHOTO_URL: 'http://127.0.0.1:1/offline' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; output = `${output}\n${error.message}`; });
    for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => { output = (output + chunk).slice(-20000); });
    }

    const startedAt = performance.now();
    let firstHealthMs = null;
    let databaseReadyMs = null;
    let health = null;
    try {
        const deadline = startedAt + 20000;
        while (performance.now() < deadline) {
            if (spawnError) throw spawnError;
            if (child.exitCode !== null) throw new Error(`HTTP worker exited early (${child.exitCode})`);
            try {
                const response = await fetch(`${baseUrl}/api/health`);
                if (response.ok) {
                    health = await response.json();
                    const elapsedMs = performance.now() - startedAt;
                    if (firstHealthMs === null) firstHealthMs = elapsedMs;
                    if (health.status === 'ONLINE (WAL)') {
                        databaseReadyMs = elapsedMs;
                        break;
                    }
                }
            } catch (error) { /* listener has not opened yet */ }
            await delay(25);
        }
        assert.ok(health, `HTTP health route did not respond.\n${output}`);
        assert.equal(health.status, 'ONLINE (WAL)', `database did not become ready.\n${output}`);

        const page = await fetch(baseUrl);
        assert.equal(page.status, 200, 'frontend root should remain served');
        assert.ok((await page.text()).length > 0, 'frontend response should not be empty');
        const mounted = await fetch(baseUrl + '/MTGDB');
        assert.equal(mounted.status, 200, 'mounted frontend should redirect to its relative-path root');
        assert.ok(mounted.url.endsWith('/MTGDB/'));
        const mountedHtml = await mounted.text();
        assert.ok(mountedHtml.includes('<base href="./">'));
        for (const asset of ['tailwind.css', 'card-api.js']) {
            const response = await fetch(baseUrl + '/MTGDB/' + asset);
            assert.equal(response.status, 200, 'mounted ' + asset + ' should be served');
        }
        assert.equal((await fetch(baseUrl + '/MTGDB/api/health')).status, 200, 'mounted API path should be served');
        assert.equal((await fetch(baseUrl + '/MTGDB/log')).status, 200, 'mounted log path should be served');
        process.stdout.write(`${JSON.stringify({ ok: true, health: { firstResponseMs: Number(firstHealthMs.toFixed(2)), databaseReadyMs: Number(databaseReadyMs.toFixed(2)), status: health.status }, checks: ['supervisor', 'http-health', 'database-ready', 'frontend-served'] })}\n`);
    } finally {
        try { await stop(child); } finally { fs.rmSync(storageDir, { recursive: true, force: true }); }
    }
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
});
