'use strict';

const UPSERT_IMAGE_CACHE_SQL = [
    'INSERT INTO image_cache (scryfall_id, type, face, rel_path, bytes, sha256, cached_at, hit_count, last_hit_at)',
    'VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)',
    'ON CONFLICT(scryfall_id, type, face) DO UPDATE SET',
    'rel_path = excluded.rel_path, bytes = excluded.bytes, sha256 = excluded.sha256, cached_at = excluded.cached_at',
].join(' ');

const statements = new WeakMap();

function applyImageChanges(db, { operation, values, rows }) {
    let sql = statements.get(db);
    if (!sql) { sql = {}; statements.set(db, sql); }
    if (operation === 'upsert') {
        sql.upsert ||= db.prepare(UPSERT_IMAGE_CACHE_SQL);
        return sql.upsert.run(...values)?.changes ?? 0;
    }
    if (operation === 'hits') {
        if (!sql.hits) {
            sql.hit = db.prepare('UPDATE image_cache SET hit_count = hit_count + ?, last_hit_at = MAX(COALESCE(last_hit_at, 0), ?) WHERE scryfall_id = ? AND type = ? AND face = ?');
            sql.hits = db.transaction((entries) => {
                for (const row of entries) sql.hit.run(row.count, row.at, row.id, row.type, row.face);
            });
        }
        sql.hits.immediate(rows);
        return rows.length;
    }
    if (operation === 'delete') {
        if (!sql.deletes) {
            sql.del = db.prepare('DELETE FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ? AND rel_path IS ? AND hit_count IS ? AND last_hit_at IS ? AND cached_at IS ?');
            sql.deletes = db.transaction((entries) => {
                let culled = 0, freedBytes = 0;
                for (const row of entries) {
                    const result = sql.del.run(row.scryfall_id, row.type, row.face, row.rel_path, row.hit_count, row.last_hit_at, row.cached_at);
                    if (result.changes) { culled++; freedBytes += row.bytes || 0; }
                }
                return { culled, freedBytes };
            });
        }
        return sql.deletes.immediate(rows);
    }
    throw new Error('Unknown image write operation.');
}

module.exports = { UPSERT_IMAGE_CACHE_SQL, applyImageChanges };
