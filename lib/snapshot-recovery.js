'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { installDatabaseFile } = require('./database-files');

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
    installSnapshot = installDatabaseFile,
    makeStagePath = () => dbPath + '.restore.' + randomUUID(),
    cleanupStage = (file) => {
        for (const suffix of ['', '-wal', '-shm']) {
            try { fsSync.unlinkSync(file + suffix); } catch (error) {
                if (error.code !== 'ENOENT') log('RESTORE_CLEANUP_ERR', error.message);
            }
        }
    },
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
        const staged = makeStagePath();
        try {
            // Validate the copy before closing or replacing the live database.
            if (restoreSnapshot) {
                await restoreSnapshot(snapshotPath, staged);
            } else {
                copyFileSync(snapshotPath, staged);
                let validationDb;
                try {
                    validationDb = openDatabase(staged);
                    const result = validationDb.prepare('PRAGMA integrity_check(1)').get();
                    if (!result || Object.values(result)[0] !== 'ok') {
                        throw new Error('Restored snapshot failed integrity_check: ' + JSON.stringify(result));
                    }
                } finally {
                    if (validationDb) validationDb.close();
                }
            }
            const db = getDb();
            if (db) {
                db.close();
                setDb(null);
            }
            const leftovers = installSnapshot(staged, dbPath, randomUUID());
            if (leftovers?.length) log('RESTORE_CLEANUP_ERR', 'Previous database files remain: ' + leftovers.join(', '));
            stats.rollbacksPerformed++;
        } finally {
            cleanupStage(staged);
        }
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
