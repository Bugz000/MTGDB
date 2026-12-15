'use strict';

// Limit each transfer to the HTTP thread even when the cache has millions of rows.
const IMAGE_AUDIT_BATCH = 5000;

function readImageAuditSnapshot(db, { budget, targetFraction, remaining }) {
    let total;
    if (remaining == null) {
        total = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM image_cache').get().total;
        if (total <= budget) return { total, candidates: [] };
        remaining = total - Math.floor(budget * targetFraction);
    }
    const candidates = [];
    let bytes = 0;
    const rows = db.prepare(`
        SELECT scryfall_id, type, face, rel_path, bytes, hit_count, last_hit_at, cached_at
        FROM image_cache
        ORDER BY hit_count ASC, COALESCE(last_hit_at, cached_at, 0) ASC, cached_at ASC
    `).iterate();
    for (const row of rows) {
        candidates.push(row);
        bytes += row.bytes || 0;
        if (bytes >= remaining || candidates.length >= IMAGE_AUDIT_BATCH) break;
    }
    return { total, candidates };
}

module.exports = { IMAGE_AUDIT_BATCH, readImageAuditSnapshot };
