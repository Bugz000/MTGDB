'use strict';

const fs = require('node:fs/promises');
const path = require('path');
const { createStatementCache } = require('../statement-cache');
const statementFor = createStatementCache();

// Cached card images can be revalidated after an hour if the file changes.
const IMAGE_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
const IMAGE_TYPES = ['small', 'normal', 'large', 'png', 'art_crop', 'border_crop'];
const IMAGE_TYPE_SET = new Set(IMAGE_TYPES);
const DFC_LAYOUTS = new Set(['transform', 'modal_dfc', 'double_faced_token', 'reversible_card']);

function isDoubleFacedLayout(layout) {
    return DFC_LAYOUTS.has(layout);
}

function registerImageCacheRoute(app, {
    getDb,
    route,
    readCardId,
    jsonError,
    log,
    stats,
    imageCacheDir,
    imageCache,
    queueForEnrichmentIfMissing,
    statFile = fs.stat,
}) {
    app.get('/cache/:scryfallId/:type.jpg', route(async (req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) {
            log('CACHE_ERR', `Rejected malformed scryfall_id in image request: ${req.params.scryfallId}`);
            return;
        }

        const type = String(req.params.type || '').toLowerCase();
        if (!imageCache.imageTypeSet.has(type)) {
            return jsonError(res, 400, `Invalid image type. Allowed: ${imageCache.imageTypes.join(', ')}`);
        }
        const face = String(req.query.face || 'front').toLowerCase() === 'back' ? 'back' : 'front';
        const db = getDb();

        // Single-faced back requests use one shared placeholder and never hit Scryfall.
        if (face === 'back') {
            let cardLayout = null;
            try { cardLayout = statementFor(db, 'SELECT layout FROM cards WHERE scryfall_id = ?').get(id); }
            catch (e) { /* fall through to generic on lookup failure too */ }
            if (!cardLayout || !imageCache.isDoubleFacedLayout(cardLayout.layout)) {
                await imageCache.ensureGenericCardBack();
                stats.cacheHits++;
                return res.sendFile(imageCache.genericCardBackAssetPath());
            }
        }

        let cacheRow = null;
        try {
            cacheRow = statementFor(db, 'SELECT scryfall_id, type, face, rel_path, bytes, hit_count, last_hit_at, cached_at FROM image_cache WHERE scryfall_id = ? AND type = ? AND face = ?').get(id, type, face);
        } catch (e) { log('CACHE_ERR', `Lookup failed: ${e.message}`); }

        if (cacheRow) {
            const fullPath = path.join(imageCacheDir, cacheRow.rel_path);
            try {
                const fileStat = await statFile(fullPath);
                if (fileStat.isFile() && fileStat.size > 0) {
                    stats.cacheHits++;
                    imageCache.recordImageHit(id, type, face).catch(() => {});
                    imageCache.queueImagePreload(id);
                    return res.sendFile(fullPath, { maxAge: IMAGE_CACHE_MAX_AGE_MS });
                }
            } catch (error) { /* missing or unreadable cache entries are stale */ }
            log('CACHE', `Cache row present but file missing/empty for ${id} (${type}/${face}) — evicting and re-fetching.`);
            // A replacement may arrive while the file check is in flight; only remove the stale row.
            imageCache.evictStaleImage(cacheRow).catch((error) => log('CACHE_ERR', 'Stale image eviction failed: ' + error.message));
        }

        stats.cacheMisses++;
        queueForEnrichmentIfMissing(id);
        log('CACHE', `Image cache MISS for ${id} (${type}/${face}). Fetching from Scryfall CDN (urgent priority)...`);
        const result = await imageCache.fetchAndCacheImage(id, type, face, 'urgent');

        if (!result.ok) {
            if (face === 'back') {
                await imageCache.ensureGenericCardBack();
                log('CACHE', `No real back face available for ${id} (${result.status === 404 ? '404 — likely single-faced' : `error: ${result.error || result.status}`}). Serving generic card back placeholder.`);
                return res.sendFile(imageCache.genericCardBackAssetPath());
            }
            return jsonError(res, result.status || 500, result.error || 'Image not found on Scryfall.');
        }

        imageCache.recordImageHit(id, type, face).catch(() => {});
        imageCache.queueImagePreload(id);
        return res.sendFile(result.path, { maxAge: IMAGE_CACHE_MAX_AGE_MS });
    }));
}

module.exports = { IMAGE_TYPES, IMAGE_TYPE_SET, IMAGE_CACHE_MAX_AGE_MS, isDoubleFacedLayout, registerImageCacheRoute };
