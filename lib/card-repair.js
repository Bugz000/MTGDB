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
    statFile = fsSync.promises.stat,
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

    async function reconcileImageCacheRows() {
        const db = getDb();
        const first = db.prepare('SELECT rowid AS row_id, rel_path, cached_at FROM image_cache ORDER BY rowid LIMIT ?');
        const next = db.prepare('SELECT rowid AS row_id, rel_path, cached_at FROM image_cache WHERE rowid > ? ORDER BY rowid LIMIT ?');
        const del = db.prepare('DELETE FROM image_cache WHERE rowid = ? AND rel_path IS ? AND cached_at IS ?');
        const remove = db.transaction((rows) => {
            let count = 0;
            for (const row of rows) count += del.run(row.row_id, row.rel_path, row.cached_at).changes;
            return count;
        });
        let cursor = null, removed = 0, unreadable = 0;
        while (true) {
            const page = cursor === null ? first.all(512) : next.all(cursor, 512);
            if (!page.length) break;
            cursor = page[page.length - 1].row_id;
            const stale = [];
            // Limit outstanding filesystem operations on slow or shared storage.
            for (let i = 0; i < page.length; i += 32) {
                await Promise.all(page.slice(i, i + 32).map(async (row) => {
                    if (!row.rel_path) { stale.push(row); return; }
                    try {
                        const stat = await statFile(join(imageCacheDir, row.rel_path));
                        if (!stat.isFile() || stat.size <= 0) stale.push(row);
                    } catch (error) {
                        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') stale.push(row);
                        else unreadable++; // Keep metadata on transient storage errors.
                    }
                }));
            }
            if (stale.length) removed += remove.immediate(stale);
        }
        if (unreadable) log('HEAL_WARN', 'Retained ' + unreadable + ' image rows after filesystem errors.');
        if (!removed) return 0;
        log('HEAL', 'Reconciled ' + removed + ' stale image_cache rows.');
        return 1;
    }

    return { purgeOrphans, purgeMalformedCards, reconcileImageCacheRows };
}

module.exports = { createCardRepairService };