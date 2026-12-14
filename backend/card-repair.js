'use strict';

const fsSync = require('node:fs');
const path = require('node:path');

const ORPHAN_PURGES = [
    {
        label: 'orphaned sales records',
        table: 'manapool_sales',
        where: 'NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = manapool_sales.scryfall_id)',
    },
    {
        label: 'orphaned card_tags rows',
        table: 'card_tags',
        where: 'NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = card_tags.scryfall_id)',
    },
    {
        label: 'orphaned rulings rows',
        table: 'rulings',
        where: 'scryfall_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.scryfall_id = rulings.scryfall_id)',
    },
];

function createCardRepairService({
    getDb,
    imageCacheDir,
    uuidRegex,
    log,
    existsSync = fsSync.existsSync,
    statSync = fsSync.statSync,
    join = path.join,
}) {
    function purgeOrphans() {
        const db = getDb();
        let actions = 0;
        for (const { label, table, where } of ORPHAN_PURGES) {
            const count = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${where}`).get().cnt;
            if (count === 0) continue;
            db.prepare(`DELETE FROM ${table} WHERE ${where}`).run();
            log('HEAL', `Purged ${count} ${label}.`);
            actions++;
        }
        return actions;
    }

    function purgeMalformedCards() {
        const db = getDb();
        const bad = [];
        for (const row of db.prepare('SELECT scryfall_id FROM cards').iterate()) {
            if (!row.scryfall_id || !uuidRegex.test(row.scryfall_id)) bad.push(row.scryfall_id);
        }
        if (bad.length === 0) return 0;
        log('HEAL', `Found ${bad.length} cards with malformed scryfall_id. Purging...`);
        const del = db.prepare('DELETE FROM cards WHERE scryfall_id = ?');
        db.transaction((ids) => { for (const id of ids) del.run(id); })(bad);
        return 1;
    }

    function reconcileImageCacheRows() {
        const db = getDb();
        const staleRows = [];
        for (const row of db.prepare('SELECT scryfall_id, type, face, rel_path FROM image_cache').iterate()) {
            try {
                const full = join(imageCacheDir, row.rel_path || '');
                if (row.rel_path && existsSync(full) && statSync(full).size > 0) continue;
            } catch (error) { /* treat unreadable files as stale */ }
            staleRows.push(row);
        }
        if (staleRows.length === 0) return 0;
        const del = db.prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?');
        db.transaction((rows) => {
            for (const row of rows) del.run(row.scryfall_id, row.type, row.face);
        })(staleRows);
        log('HEAL', `Reconciled ${staleRows.length} stale image_cache rows.`);
        return 1;
    }

    return { purgeOrphans, purgeMalformedCards, reconcileImageCacheRows };
}

module.exports = { createCardRepairService };