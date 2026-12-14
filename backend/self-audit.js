'use strict';

const REQUIRED_TABLES = ['cards', 'card_tags', 'rulings', 'manapool_sales', 'image_cache', 'sync_state', 'import_audit', 'audit_log'];

function createSelfAuditService({
    getDb,
    initDatabase,
    cardRepair,
    withImportLock,
    auditManapoolCompleteness,
    updateCounts,
    trimAuditLog,
    stats,
    log,
    auditLog,
    now = Date.now,
    requiredTables = REQUIRED_TABLES,
}) {
    let isHealing = false;

    async function runSelfAudit({ deep = false } = {}) {
        if (isHealing) { log('AUDIT', 'Self-audit already in progress; skipping overlapping run.'); return; }
        isHealing = true;
        log('AUDIT', deep ? 'Running deep database and source-data audit...' : 'Running lightweight database schema audit...');
        try {
            const db = getDb();
            if (!db) { log('AUDIT', 'No live database handle right now — skipping this audit cycle.'); return; }

            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((table) => table.name);
            const missingTables = requiredTables.filter((table) => !tables.includes(table));
            if (missingTables.length > 0) {
                auditLog('CRITICAL', 'AUDIT_SCHEMA_FAIL', 'Critical table(s) missing: ' + missingTables.join(', ') + '. Repairing schema.');
                await initDatabase();
                return;
            }

            let healActions = 0;
            if (deep) {
                try {
                    healActions += await withImportLock('self_heal_purge', async () =>
                        cardRepair.purgeOrphans() + cardRepair.purgeMalformedCards() + cardRepair.reconcileImageCacheRows());
                } catch (purgeError) {
                    log('AUDIT_ERR', 'Purge pass failed; archived imports remain replayable: ' + purgeError.message);
                }

                try {
                    const manapoolAudit = await auditManapoolCompleteness();
                    if (manapoolAudit && manapoolAudit.triggeredReimport) healActions++;
                } catch (error) {
                    log('AUDIT_ERR', 'ManaPool completeness audit failed: ' + error.message);
                }
            }

            updateCounts();
            if (stats.cardsMissingScryfallData > 0) {
                log('AUDIT', stats.cardsMissingScryfallData.toLocaleString() + ' card(s) still missing cross-referenced Scryfall data — background enrichment trickle is closing this gap.');
            }

            try { db.pragma('wal_checkpoint(PASSIVE)'); } catch (error) { log('AUDIT_ERR', 'WAL checkpoint failed: ' + error.message); }
            trimAuditLog();

            stats.healActionsTaken += healActions;
            stats.lastAuditStatus = healActions > 0 ? 'Healed (' + healActions + ' action(s))' : (deep ? 'Healthy (OK)' : 'Schema OK (deep audit manual)');
            stats.lastAuditAt = now();
            auditLog('INFO', 'AUDIT_SUCCESS', 'Self-audit complete. ' + healActions + ' heal action(s) taken.');
        } catch (error) {
            auditLog('ERROR', 'AUDIT_ERR', 'Audit anomaly: ' + error.message);
            stats.lastAuditStatus = 'Audit failed; retry scheduled';
            stats.lastAuditAt = now();
        } finally {
            isHealing = false;
            updateCounts();
        }
    }

    return { runSelfAudit };
}

module.exports = { REQUIRED_TABLES, createSelfAuditService };