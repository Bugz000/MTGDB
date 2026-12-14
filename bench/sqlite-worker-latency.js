'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL } = require('../backend/schema');
const { createDatabaseMigrations } = require('../backend/migrations');
const { ScryfallQuery } = require('../backend/search-query');

if (!isMainThread) {
    const db = new Database(workerData.dbPath, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 5000');
    const point = db.prepare(workerData.pointSql);
    const count = db.prepare(workerData.countSql);
    const page = db.prepare(workerData.pageSql);
    const windowPage = db.prepare(workerData.windowPageSql);
    parentPort.postMessage({ ready: true, sqlite: db.prepare('SELECT sqlite_version() AS v').get().v });
    parentPort.on('message', (message) => {
        try {
            let result;
            if (message.kind === 'point') result = point.get(message.cardId);
            else if (message.kind === 'window-search') {
                const rows = windowPage.all(...workerData.pageParams);
                const total = rows.length ? rows[0].__total_cards : count.get(...workerData.countParams).cnt;
                for (const row of rows) delete row.__total_cards;
                result = { total, rows };
            } else result = { total: count.get(...workerData.countParams).cnt, rows: page.all(...workerData.pageParams) };
            parentPort.postMessage({ id: message.id, result });
        } catch (error) {
            parentPort.postMessage({ id: message.id, error: error.message });
        }
    });
} else {
    function cardId(i) {
        return '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
    }

    function percentile(values, p) {
        const sorted = values.slice().sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] || 0;
    }

    async function measure(samples, fn) {
        const values = [];
        const started = performance.now();
        for (let i = 0; i < samples; i++) {
            const one = performance.now();
            await fn(i);
            values.push(performance.now() - one);
        }
        const elapsedMs = performance.now() - started;
        return {
            samples: samples,
            p50Ms: Number(percentile(values, 0.5).toFixed(3)),
            p95Ms: Number(percentile(values, 0.95).toFixed(3)),
            requestsPerSecond: Number((samples * 1000 / elapsedMs).toFixed(0))
        };
    }

    async function measureBurst(samples, fn) {
        let maxTimerLagMs = 0;
        let lastTick = performance.now();
        const timer = setInterval(() => {
            const now = performance.now();
            maxTimerLagMs = Math.max(maxTimerLagMs, now - lastTick - 1);
            lastTick = now;
        }, 1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        maxTimerLagMs = 0;
        lastTick = performance.now();
        const started = performance.now();
        const durations = [];
        const pending = [];
        for (let i = 0; i < samples; i++) {
            const one = performance.now();
            const result = fn(i);
            if (result && typeof result.then === 'function') {
                pending.push(result.then((value) => {
                    durations.push(performance.now() - started);
                    return value;
                }));
            } else {
                durations.push(performance.now() - started);
                pending.push(Promise.resolve(result));
            }
        }
        await Promise.all(pending);
        const elapsedMs = performance.now() - started;
        await new Promise((resolve) => setTimeout(resolve, 5));
        clearInterval(timer);
        return {
            requests: samples,
            elapsedMs: Number(elapsedMs.toFixed(2)),
            p50Ms: Number(percentile(durations, 0.5).toFixed(3)),
            p95Ms: Number(percentile(durations, 0.95).toFixed(3)),
            requestsPerSecond: Number((samples * 1000 / elapsedMs).toFixed(0)),
            maxTimerLagMs: Number(maxTimerLagMs.toFixed(3))
        };
    }

    function createWorkerClient(data) {
        const worker = new Worker(__filename, { workerData: data });
        const pending = new Map();
        let nextId = 0;
        let readyResolve;
        let readyReject;
        const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
        worker.on('message', (message) => {
            if (message.ready) { readyResolve(message.sqlite); return; }
            const callbacks = pending.get(message.id);
            if (!callbacks) return;
            pending.delete(message.id);
            if (message.error) callbacks.reject(new Error(message.error));
            else callbacks.resolve(message.result);
        });
        worker.on('error', (error) => {
            readyReject(error);
            for (const callbacks of pending.values()) callbacks.reject(error);
            pending.clear();
        });
        return {
            worker,
            ready,
            request(message) {
                return new Promise((resolve, reject) => {
                    const id = ++nextId;
                    pending.set(id, { resolve, reject });
                    try { worker.postMessage({ ...message, id }); }
                    catch (error) { pending.delete(id); reject(error); }
                });
            }
        };
    }

    async function main() {
        const rows = Math.max(1000, Number(process.argv[2]) || 30000);
        const readSamples = Math.max(50, Number(process.argv[3]) || 500);
        const searchSamples = Math.max(3, Number(process.argv[4]) || 7);
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-read-worker-bench-'));
        const dbPath = path.join(tempDir, 'cards.db');
        const db = new Database(dbPath);
        const readers = [];

        try {
            for (const pragma of DB_PRAGMAS) db.pragma(pragma);
            db.exec(SCHEMA_SQL);
            createDatabaseMigrations({ getDb: () => db, log: () => {}, auditLog: () => {} }).ensureFtsIndex();
            const insert = db.prepare('INSERT INTO cards(scryfall_id, name, type_line, oracle_text, flavor_text) VALUES (?, ?, ?, ?, ?)');
            const insertBatch = db.transaction((start, end) => {
                for (let i = start; i < end; i++) {
                    const oracle = i % 10 === 0 ? 'Swift flight grants flying and vigilance.' : 'A steady companion walks the forest.';
                    insert.run(cardId(i + 1), i % 100 === 0 ? 'Swift Flight ' + i : 'Synthetic Card ' + i,
                        i % 10 === 0 ? 'Creature - Bird' : 'Creature - Human', oracle, 'Synthetic flavor text.');
                }
            });
            for (let start = 0; start < rows; start += 1000) insertBatch(start, Math.min(rows, start + 1000));

            const query = new ScryfallQuery('oracle:"swift flight"');
            const where = query.where();
            const countSql = 'SELECT COUNT(*) AS cnt FROM cards WHERE ' + where.sql;
            const pageSql = 'SELECT scryfall_id, name, type_line, oracle_text FROM cards WHERE ' + where.sql
                + ' ORDER BY ' + query.orderSql + ' LIMIT ? OFFSET ?';
            const windowPageSql = 'SELECT scryfall_id, name, type_line, oracle_text, COUNT(*) OVER() AS __total_cards FROM cards WHERE '
                + where.sql + ' ORDER BY ' + query.orderSql + ' LIMIT ? OFFSET ?';
            const countParams = where.params;
            const pageParams = [...where.params, ...query.orderParams, 175, 0];
            const pointSql = 'SELECT name, type_line, oracle_text FROM cards WHERE scryfall_id = ?';
            const directPoint = db.prepare(pointSql);
            const directCount = db.prepare(countSql);
            const directPage = db.prepare(pageSql);
            const directWindowPage = db.prepare(windowPageSql);
            const directSearch = () => ({
                total: directCount.get(...countParams).cnt,
                rows: directPage.all(...pageParams)
            });
            const directWindowSearch = () => {
                const rows = directWindowPage.all(...pageParams);
                const total = rows.length ? rows[0].__total_cards : directCount.get(...countParams).cnt;
                for (const row of rows) delete row.__total_cards;
                return { total, rows };
            };

            const readerData = { dbPath, pointSql, countSql, pageSql, windowPageSql, countParams, pageParams };
            const workerStart = performance.now();
            const firstReader = createWorkerClient(readerData);
            readers.push(firstReader);
            const sqliteWorkerVersion = await firstReader.ready;
            const startupMs = Number((performance.now() - workerStart).toFixed(2));
            const readWorker = firstReader.request;

            const poolStart = performance.now();
            while (readers.length < 4) readers.push(createWorkerClient(readerData));
            await Promise.all(readers.map((reader) => reader.ready));
            const poolAdditionalWorkersReadyMs = Number((performance.now() - poolStart).toFixed(2));
            const poolRequest = (size, message, index) => readers[index % size].request(message);

            const ids = Array.from({ length: readSamples }, (_, i) => cardId((i % rows) + 1));
            const pointInProcess = await measure(readSamples, (i) => directPoint.get(ids[i]));
            const pointWorker = await measure(readSamples, (i) => readWorker({ kind: 'point', cardId: ids[i] }));
            const searchInProcess = await measure(searchSamples, directSearch);
            const searchWorker = await measure(searchSamples, () => readWorker({ kind: 'search' }));
            const windowSearchInProcess = await measure(searchSamples, directWindowSearch);
            const windowSearchWorker = await measure(searchSamples, () => readWorker({ kind: 'window-search' }));
            const burstSamples = Math.min(readSamples, 1000);
            const eventLoopInProcess = await measureBurst(burstSamples, (i) => directPoint.get(ids[i]));
            const eventLoopWorker1 = await measureBurst(burstSamples, (i) => readWorker({ kind: 'point', cardId: ids[i] }));
            const eventLoopWorker2 = await measureBurst(burstSamples, (i) => poolRequest(2, { kind: 'point', cardId: ids[i] }, i));
            const eventLoopWorker4 = await measureBurst(burstSamples, (i) => poolRequest(4, { kind: 'point', cardId: ids[i] }, i));
            const burstSearchSamples = Math.max(8, searchSamples * 2);
            const searchBurstInProcess = await measureBurst(burstSearchSamples, () => directSearch());
            const searchBurstWorker1 = await measureBurst(burstSearchSamples, () => readWorker({ kind: 'search' }));
            const searchBurstWorker2 = await measureBurst(burstSearchSamples, (i) => poolRequest(2, { kind: 'search' }, i));
            const searchBurstWorker4 = await measureBurst(burstSearchSamples, (i) => poolRequest(4, { kind: 'search' }, i));
            const windowSearchBurstInProcess = await measureBurst(burstSearchSamples, () => directWindowSearch());
            const windowSearchBurstWorker4 = await measureBurst(burstSearchSamples, (i) => poolRequest(4, { kind: 'window-search' }, i));

            const direct = directSearch();
            const offThread = await readWorker({ kind: 'search' });
            const windowed = directWindowSearch();
            const windowedWorker = await readWorker({ kind: 'window-search' });
            assert.equal(offThread.total, direct.total);
            assert.deepEqual(offThread.rows, direct.rows);
            assert.equal(windowed.total, direct.total);
            assert.deepEqual(windowed.rows, direct.rows);
            assert.deepEqual(windowedWorker, offThread);

            process.stdout.write(JSON.stringify({
                node: process.version,
                sqliteVersion: db.prepare('SELECT sqlite_version() AS v').get().v,
                workerSqliteVersion: sqliteWorkerVersion,
                rows: rows,
                searchMatches: direct.total,
                workerStartupMs: startupMs,
                pointRead: { inProcess: pointInProcess, workerRoundTrip: pointWorker },
                oracleSearch: { inProcess: searchInProcess, workerRoundTrip: searchWorker },
                oracleSearchWindowCount: { inProcess: windowSearchInProcess, workerRoundTrip: windowSearchWorker },
                eventLoopBurst: { inProcess: eventLoopInProcess, workerPool1: eventLoopWorker1, workerPool2: eventLoopWorker2, workerPool4: eventLoopWorker4 },
                concurrentSearchBurst: { inProcess: searchBurstInProcess, workerPool1: searchBurstWorker1, workerPool2: searchBurstWorker2, workerPool4: searchBurstWorker4 },
                concurrentSearchBurstWindowCount: { inProcess: windowSearchBurstInProcess, workerPool4: windowSearchBurstWorker4 },
                workerPoolAdditionalConnectionsReadyMs: poolAdditionalWorkersReadyMs,
                note: 'Synthetic local SQLite database; sequential timings and concurrent bursts omit the Express and network layers.'
            }) + '\n');
        } finally {
            await Promise.all(readers.map((reader) => reader.worker.terminate()));
            if (db.open) {
                try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (error) { /* temporary database cleanup still proceeds */ }
                db.close();
            }
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    }

    main().catch((error) => {
        process.stderr.write(String(error.stack || error) + '\n');
        process.exitCode = 1;
    });
}
