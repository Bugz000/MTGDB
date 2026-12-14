'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { removeDatabaseSidecars } = require('./database-files');

function createSnapshotRecovery({
    snapshotDir,
    retentionCount = 10,
    dbPath,
    getDb,
    setDb,
    openDatabase,
    lock,
    stats,
    log = () => {},
    auditLog = () => {},
    listDir = fs.readdir,
    statFile = fs.stat,
    unlinkFile = fs.unlink,
    copyFileSync = fsSync.copyFileSync,
    restoreSnapshot = null,
    deleteSidecars = removeDatabaseSidecars,
    join = path.join,
    basename = path.basename,
}) {
    async function listSnapshots(excludePaths = []) {
        const found = [];
        const excluded = new Set(excludePaths);
        try {
            for (const name of await listDir(snapshotDir)) {
                if (!name.endsWith('.db.bak')) continue;
                const full = join(snapshotDir, name);
                if (excluded.has(full)) continue;
                try { found.push({ path: full, mtimeMs: (await statFile(full)).mtimeMs }); }
                catch (error) { /* a snapshot may vanish while scanning */ }
            }
        } catch (error) { return []; }
        return found.sort((first, second) => second.mtimeMs - first.mtimeMs);
    }

    async function pruneOldSnapshots() {
        try {
            for (const { path: full } of (await listSnapshots()).slice(retentionCount)) {
                await unlinkFile(full).catch(() => {});
                log('SNAPSHOT_PRUNE', `Removed aged snapshot ${basename(full)}`);
            }
        } catch (error) {
            log('SNAPSHOT_PRUNE_ERR', error.message);
        }
    }

    async function restoreDatabaseFromExactSnapshot(snapshotPath) {
        const db = getDb();
        if (db) {
            try { db.close(); } catch (error) { /* noop */ }
            setDb(null);
        }
        deleteSidecars(dbPath);
        if (restoreSnapshot) {
            await restoreSnapshot(snapshotPath, dbPath);
        } else {
            copyFileSync(snapshotPath, dbPath);

            let validationDb = null;
            try {
                validationDb = openDatabase(dbPath);
                const result = validationDb.prepare('PRAGMA integrity_check(1)').get();
                const integrity = { ok: !!result && Object.values(result)[0] === 'ok', result };
                validationDb.close();
                validationDb = null;
                if (!integrity.ok) throw new Error(`Restored snapshot failed integrity_check: ${JSON.stringify(integrity.result)}`);
            } catch (error) {
                if (validationDb) {
                    try { validationDb.close(); } catch (closeError) { /* noop */ }
                }
                throw error;
            }
        }
        stats.rollbacksPerformed++;
    }

    async function restoreFromBestAvailableSnapshotLocked(reason, excludePaths = []) {
        const candidates = await listSnapshots(excludePaths);
        if (candidates.length === 0) {
            log('RESTORE', `[${reason}] No retained snapshots available to restore from.`);
            return false;
        }

        for (const { path: full } of candidates) {
            log('RESTORE', `[${reason}] Attempting restore from snapshot: ${basename(full)}`);
            try {
                await restoreDatabaseFromExactSnapshot(full);
                auditLog('INFO', 'RESTORE_SUCCESS', `[${reason}] Successfully restored from snapshot ${basename(full)}.`);
                return true;
            } catch (error) {
                auditLog('ERROR', 'RESTORE_CANDIDATE_FAIL', `[${reason}] Snapshot ${basename(full)} was itself unusable (${error.message}) — trying next-oldest retained snapshot.`);
            }
        }
        auditLog('CRITICAL', 'RESTORE_EXHAUSTED', `[${reason}] Every retained snapshot (${candidates.length}) failed to restore.`);
        return false;
    }

    async function restoreFromBestAvailableSnapshot(reason) {
        const release = await lock.acquire();
        stats.dbLockActive = `restore:${reason}`;
        try {
            return await restoreFromBestAvailableSnapshotLocked(reason);
        } finally {
            stats.dbLockActive = 'None';
            release();
        }
    }

    return {
        listSnapshots,
        pruneOldSnapshots,
        restoreDatabaseFromExactSnapshot,
        restoreFromBestAvailableSnapshotLocked,
        restoreFromBestAvailableSnapshot,
    };
}

module.exports = { createSnapshotRecovery };
