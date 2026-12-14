'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

function bytesOverBudget(usedBytes, budgetBytes, targetFraction) {
    if (usedBytes <= budgetBytes) return 0;
    return usedBytes - Math.floor(budgetBytes * targetFraction);
}

function createDiskAuditor({
    getDb,
    withWriteLock,
    imageCacheDir,
    archiveSourceDirs,
    snapshotDir,
    cacheBudgetBytes,
    archiveBudgetBytes,
    targetFraction,
    formatBytes,
    listSnapshots,
    dirTotalBytes,
    stats,
    log = () => {},
    auditLog = () => {},
    updateCounts = () => {},
    updateUI = () => {},
    fsPromises = fs,
    fsNative = fsSync,
    pathOps = path,
    now = Date.now,
}) {
    async function auditImageCacheBudget() {
        const nothing = { culled: 0, freedBytes: 0 };
        const db = getDb();
        if (!db) return nothing;

        let totalBytes = 0;
        try { totalBytes = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM image_cache').get().total; }
        catch (error) { log('DISK_AUDIT_ERR', `Could not compute image cache size: ${error.message}`); return nothing; }

        stats.diskCacheBytesUsed = totalBytes;
        const toFree = bytesOverBudget(totalBytes, cacheBudgetBytes, targetFraction);
        if (toFree === 0) return nothing;

        log('DISK_AUDIT', `Image cache (${formatBytes(totalBytes)}) is over budget (${formatBytes(cacheBudgetBytes)}). Culling least-used images to free ~${formatBytes(toFree)}...`);

        let candidates;
        try {
            candidates = db.prepare(`
                SELECT scryfall_id, type, face, rel_path, bytes, hit_count, last_hit_at, cached_at
                FROM image_cache
                ORDER BY hit_count ASC, COALESCE(last_hit_at, cached_at, 0) ASC, cached_at ASC
            `).all();
        } catch (error) {
            log('DISK_AUDIT_ERR', `Could not enumerate image cache candidates: ${error.message}`);
            return nothing;
        }

        let culled = 0;
        let freed = 0;
        await withWriteLock(async () => {
            const del = getDb().prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?');
            for (const row of candidates) {
                if (freed >= toFree) break;
                try {
                    if (row.rel_path) {
                        try { fsNative.unlinkSync(pathOps.join(imageCacheDir, row.rel_path)); }
                        catch (error) { /* an already-missing image can still be removed from the index */ }
                    }
                    del.run(row.scryfall_id, row.type, row.face);
                    freed += row.bytes || 0;
                    culled++;
                } catch (error) {
                    log('DISK_AUDIT_ERR', `Failed to cull cached image ${row.scryfall_id}/${row.type}/${row.face}: ${error.message}`);
                }
            }
        });

        stats.diskCacheBytesUsed = Math.max(0, totalBytes - freed);
        if (culled > 0) log('DISK_AUDIT', `Culled ${culled} least-used cached image(s), freeing ${formatBytes(freed)}.`);
        return { culled, freedBytes: freed };
    }

    async function collectArchiveCullCandidates() {
        const candidates = [];
        for (const snapshot of (await listSnapshots()).slice(1)) {
            candidates.push({
                kind: 'snapshot',
                label: pathOps.basename(snapshot.path),
                path: snapshot.path,
                mtimeMs: snapshot.mtimeMs,
                bytes: 0,
            });
        }
        for (const candidate of candidates) {
            try { candidate.bytes = (await fsPromises.stat(candidate.path)).size; }
            catch (error) { /* a snapshot may disappear during the scan */ }
        }

        for (const sourceDir of archiveSourceDirs) {
            try {
                const dayNames = (await fsPromises.readdir(sourceDir)).sort().reverse();
                for (const dayName of dayNames.slice(1)) {
                    const full = pathOps.join(sourceDir, dayName);
                    let stat;
                    try { stat = await fsPromises.stat(full); }
                    catch (error) { continue; }
                    if (!stat.isDirectory()) continue;
                    candidates.push({
                        kind: 'archive_day',
                        label: `${pathOps.basename(sourceDir)}/${dayName}`,
                        path: full,
                        mtimeMs: stat.mtimeMs,
                        bytes: await dirTotalBytes(full),
                    });
                }
            } catch (error) { /* a source folder may not exist yet */ }
        }
        return candidates;
    }

    async function computeArchiveTotalBytes() {
        let total = 0;
        for (const dir of [...archiveSourceDirs, snapshotDir]) total += await dirTotalBytes(dir);
        return total;
    }

    async function auditArchiveBudget() {
        const nothing = { culled: 0, freedBytes: 0 };
        let totalBytes;
        try { totalBytes = await computeArchiveTotalBytes(); }
        catch (error) { log('DISK_AUDIT_ERR', `Could not compute archive size: ${error.message}`); return nothing; }

        stats.diskArchiveBytesUsed = totalBytes;
        const toFree = bytesOverBudget(totalBytes, archiveBudgetBytes, targetFraction);
        if (toFree === 0) return nothing;

        log('DISK_AUDIT', `Backup/snapshot archive (${formatBytes(totalBytes)}) is over budget (${formatBytes(archiveBudgetBytes)}). Culling oldest first to free ~${formatBytes(toFree)}...`);
        const candidates = await collectArchiveCullCandidates();
        candidates.sort((first, second) => first.mtimeMs - second.mtimeMs);

        let culled = 0;
        let freed = 0;
        for (const candidate of candidates) {
            if (freed >= toFree) break;
            try {
                if (candidate.kind === 'snapshot') await fsPromises.unlink(candidate.path);
                else await fsPromises.rm(candidate.path, { recursive: true, force: true });
                freed += candidate.bytes;
                culled++;
                const label = candidate.kind === 'snapshot' ? 'snapshot' : 'archive day';
                log('DISK_AUDIT', `Culled ${label} ${candidate.label} (${formatBytes(candidate.bytes)}).`);
            } catch (error) {
                log('DISK_AUDIT_ERR', `Failed to cull ${candidate.label}: ${error.message}`);
            }
        }

        stats.diskArchiveBytesUsed = Math.max(0, totalBytes - freed);
        return { culled, freedBytes: freed };
    }

    let auditing = false;
    async function runDiskSpaceAudit() {
        if (auditing) { log('DISK_AUDIT', 'Disk space audit already in progress; skipping overlapping run.'); return; }
        auditing = true;
        try {
            const cacheResult = await auditImageCacheBudget();
            const archiveResult = await auditArchiveBudget();
            const totalCulled = cacheResult.culled + archiveResult.culled;
            const totalFreed = cacheResult.freedBytes + archiveResult.freedBytes;

            stats.imagesCulledForSpace += cacheResult.culled;
            stats.archiveItemsCulledForSpace += archiveResult.culled;
            stats.bytesFreedForSpace += totalFreed;
            stats.lastDiskAuditAt = now();
            stats.diskAuditStatus = totalCulled > 0 ? `Culled ${totalCulled} item(s), freed ${formatBytes(totalFreed)}` : 'Within budget';

            if (totalCulled > 0) {
                auditLog('INFO', 'DISK_AUDIT_SUCCESS', `Disk space audit culled ${cacheResult.culled} image(s) and ${archiveResult.culled} archive item(s), freeing ${formatBytes(totalFreed)} total.`);
                updateCounts();
            }
        } catch (error) {
            stats.diskAuditStatus = `Error: ${error.message}`;
            auditLog('ERROR', 'DISK_AUDIT_ERR', `Disk space audit failed: ${error.message}`);
        } finally {
            auditing = false;
            updateUI();
        }
    }

    return {
        auditImageCacheBudget,
        collectArchiveCullCandidates,
        computeArchiveTotalBytes,
        auditArchiveBudget,
        runDiskSpaceAudit,
    };
}

module.exports = { bytesOverBudget, createDiskAuditor };