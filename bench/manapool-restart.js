'use strict';

// Compare the production sync path with and without its verified archive cache.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { DB_PRAGMAS, SCHEMA_SQL } = require('../backend/schema');
const { JsonlLedger } = require('../backend/jsonl-ledger');
const { createManapoolImportService } = require('../backend/manapool-import');
const { createManapoolSyncService } = require('../backend/manapool-sync');

const count = Number(process.argv[2] || 100000);
if (!Number.isSafeInteger(count) || count < 20000 || count > 1000000) {
    throw new Error('Choose between 20000 and 1000000 synthetic entries.');
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-restart-bench-'));
const date = '2026-01-01';
let db;
async function main() {
    const backupDir = path.join(root, 'backups');
    const day = path.join(backupDir, date);
    fs.mkdirSync(day, { recursive: true });
    const archive = path.join(day, 'singles.json');
    const fd = fs.openSync(archive, 'w');
    try {
        fs.writeSync(fd, '{"data":[');
        for (let start = 0; start < count; start += 1000) {
            const rows = [];
            for (let i = start; i < Math.min(count, start + 1000); i++) {
                const id = '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
                rows.push(JSON.stringify({ scryfall_id: id, price_cents_nm: 100 }));
            }
            fs.writeSync(fd, (start ? ',' : '') + rows.join(','));
        }
        fs.writeSync(fd, ']}');
    } finally { fs.closeSync(fd); }
    // The production cache treats files below 1 MiB as incomplete.
    if (fs.statSync(archive).size < 1024 * 1024) throw new Error('Archive too small.');
    db = new Database(path.join(root, 'cards.db'));
    for (const pragma of DB_PRAGMAS) db.pragma(pragma);
    db.exec(SCHEMA_SQL);
    const ledger = new JsonlLedger(path.join(root, 'ledger.jsonl'));
    const noop = () => {};
    const importer = createManapoolImportService({
        getDb: () => db, getLedger: () => ledger,
        withImportLock: (_name, fn) => fn(), updateCounts: noop, log: noop,
    });
    const read = db.prepare('SELECT value FROM sync_state WHERE key = ?');
    const write = db.prepare('INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at');
    const sync = createManapoolSyncService({
        backupDir, rootDir: root, todayStamp: () => date,
        getSyncState: (key) => read.get(key)?.value || null,
        setSyncState: (key, value) => write.run(key, value, Date.now()),
        stats: {}, updateUI: noop, addHistory: noop, formatBytes: String,
        log: noop, auditLog: noop, updateCounts: noop, transfers: { end: noop },
        ingestFile: importer.ingestFile, recordImportAudit: importer.recordImportAudit,
        getCompletedImport: (day) => db.prepare("SELECT file_entry_count, imported_count FROM import_audit WHERE date=? AND source='manapool' AND status='complete' AND skipped_count=0").get(day),
    });
    async function measure() {
        const start = performance.now();
        await sync.runSync();
        return +(performance.now() - start).toFixed(2);
    }
    const initialMs = await measure();
    const cachedRestartMs = await measure();
    write.run('manapool_archive_signature', '', Date.now());
    const replayMs = await measure();
    const rows = db.prepare('SELECT count(*) AS n FROM manapool_sales').get().n;
    if (rows !== count) throw new Error('Unexpected sale count: ' + rows);
    console.log(JSON.stringify({ entries: count, archiveBytes: fs.statSync(archive).size, initialMs, cachedRestartMs, replayMs, rows }, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    db?.close();
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('mtgdb-restart-bench-')) {
        throw new Error('Unexpected temporary directory');
    }
    fs.rmSync(root, { recursive: true, force: true });
});
