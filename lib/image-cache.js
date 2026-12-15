'use strict';

const cryptoDefault = require('node:crypto');
const { SCRYFALL_USER_AGENT } = require('./scryfall-card-client');
const fsSyncDefault = require('node:fs');
const fsDefault = require('node:fs/promises');
const pathDefault = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { pipeline: pipelineDefault } = require('node:stream/promises');
const { IMAGE_TYPES, IMAGE_TYPE_SET, isDoubleFacedLayout } = require('./routes/images');

const { UPSERT_IMAGE_CACHE_SQL, applyImageChanges } = require('./image-writes');
const { createImageHitBuffer } = require('./image-hit-buffer');

const GENERIC_CARD_BACK_SVG = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="488" height="680" viewBox="0 0 488 680">',
    '<rect width="488" height="680" rx="24" fill="#1a1a2e"/>',
    '<rect x="14" y="14" width="460" height="652" rx="18" fill="#0f0f1a" stroke="#c9a86a" stroke-width="4"/>',
    '<circle cx="244" cy="340" r="150" fill="none" stroke="#c9a86a" stroke-width="6"/>',
    '<circle cx="244" cy="340" r="110" fill="none" stroke="#c9a86a" stroke-width="3"/>',
    '<text x="244" y="354" font-family="Georgia, serif" font-size="44" fill="#c9a86a" text-anchor="middle" font-weight="bold">MTG</text>',
    '<text x="244" y="640" font-family="Georgia, serif" font-size="15" fill="#6a6a7a" text-anchor="middle">No back face — single-faced card</text>',
    '</svg>',
].join('');

const DEFAULT_CARD_BACK_PHOTO_URLS = [
    ...(process.env.MTG_CARD_BACK_PHOTO_URL ? [process.env.MTG_CARD_BACK_PHOTO_URL] : []),
    'https://cards.scryfall.io/back.png',
    'https://gamepedia.cursecdn.com/mtgsalvation_gamepedia/f/f8/Magic_card_back.jpg',
];

function createImageCacheService({
    imageCacheDir,
    imageBaseUrl = 'https://cards.scryfall.io',
    photoUrls = DEFAULT_CARD_BACK_PHOTO_URLS,
    photoTimeoutMs = 20_000,
    imageTimeoutMs = 30_000,
    fsSync = fsSyncDefault,
    fs = fsDefault,
    path = pathDefault,
    crypto = cryptoDefault,
    pipeline = pipelineDefault,
    ReadableClass = Readable,
    PassThroughClass = PassThrough,
    fetchImpl = fetch,
    imageLimiter,
    transfers,
    getDb,
    withWriteLock,
    writeImageChanges,
    addHistory,
    formatBytes,
    log,
    updateCounts,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
}) {
    const writeChanges = writeImageChanges || ((change) => applyImageChanges(getDb(), change));
    const hitBuffer = createImageHitBuffer({
        getDb, withWriteLock, log, now,
        writeHits: (rows) => writeChanges({ operation: 'hits', rows }),
    });
    const downloads = new Map();
    const preloads = new Set();
    const genericSvgPath = path.join(imageCacheDir, '_generic_card_back.svg');
    const genericPhotoPath = path.join(imageCacheDir, '_generic_card_back_photo.jpg');
    let genericPhotoReady = false;
    let genericSvgReady = null;

    function ensureGenericCardBack() {
        if (genericSvgReady) return genericSvgReady;
        genericSvgReady = (async () => {
            try {
                await fs.access(genericSvgPath);
                return true;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }

            try {
                await fs.writeFile(genericSvgPath, GENERIC_CARD_BACK_SVG, { flag: 'wx' });
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                await fs.access(genericSvgPath);
            }
            return true;
        })().catch((error) => {
            genericSvgReady = null;
            log('CACHE_ERR', 'Failed to write generic card back SVG fallback: ' + error.message);
            return false;
        });
        return genericSvgReady;
    }

    async function ensureGenericCardBackPhoto() {
        if (fsSync.existsSync(genericPhotoPath) && fsSync.statSync(genericPhotoPath).size > 0) {
            genericPhotoReady = true;
            return true;
        }

        const errors = [];
        for (const url of photoUrls) {
            const tmpFile = genericPhotoPath + '.part';
            try {
                const controller = new AbortController();
                const timeout = setTimer(() => controller.abort(), photoTimeoutMs);
                try {
                    const response = await fetchImpl(url, { signal: controller.signal, headers: { 'User-Agent': 'MTG-Oracle-Daemon/4.0' } });
                    if (!response.ok) throw new Error('HTTP ' + response.status);
                    await pipeline(ReadableClass.fromWeb(response.body), fsSync.createWriteStream(tmpFile), { signal: controller.signal });
                } finally { clearTimer(timeout); }
                if ((await fs.stat(tmpFile)).size === 0) throw new Error('downloaded file was empty');
                await fs.rename(tmpFile, genericPhotoPath);

                genericPhotoReady = true;
                log('CACHE', 'Generic card back photo cached from ' + url + ' — single-faced cards will now show the real card back on flip instead of the SVG placeholder.');
                return true;
            } catch (error) {
                await fs.unlink(tmpFile).catch(() => {});
                errors.push(url + ' (' + error.message + ')');
            }
        }

        genericPhotoReady = false;
        log('CACHE_ERR', 'Could not download the real generic card back photo from any candidate URL — ' + errors.join('; ') + '. Falling back to the SVG placeholder for now — will retry on next boot.');
        return false;
    }

    function genericCardBackAssetPath() {
        return genericPhotoReady ? genericPhotoPath : genericSvgPath;
    }

    async function recordImageHit(scryfallId, type, face) {
        hitBuffer.record(scryfallId, type, face);
    }

    async function evictStaleImage(row) {
        const originalDb = getDb();
        if (!originalDb) return;
        await withWriteLock(async () => {
            if (getDb() !== originalDb) return;
            await writeChanges({ operation: 'delete', rows: [row] });
        });
    }

    function fetchAndCacheImage(id, type, face = 'front', priority = 'urgent') {
        const key = id + ':' + type + ':' + face;
        const existing = downloads.get(key);
        if (existing) {
            if (priority === 'urgent' && existing.priority !== 'urgent') {
                existing.priority = 'urgent';
                existing.slot.promote?.();
            }
            return existing.promise;
        }
        const entry = { priority, slot: imageLimiter.acquire(priority) };
        entry.promise = downloadImage(id, type, face, entry).finally(() => downloads.delete(key));
        downloads.set(key, entry);
        return entry.promise;
    }

    async function downloadImage(id, type, face, entry) {
        const extension = type === 'png' ? '.png' : '.jpg';
        const relPath = id + '_' + type + '_' + face + extension;
        const fullPath = path.join(imageCacheDir, relPath);
        const dlKey = 'img_' + id + '_' + type + '_' + face;
        const dlName = 'Img: ' + id.substring(0, 8) + ' (' + type + '/' + face + ')';

        const release = await entry.slot;
        try {
            const url = imageBaseUrl + '/' + type + '/' + face + '/' + id.charAt(0) + '/' + id.charAt(1) + '/' + id + extension;

            return await transfers.run(dlKey, dlName, async (onProgress) => {
                const controller = new AbortController();
                const timeout = setTimer(() => controller.abort(), imageTimeoutMs);
                try {
                    const response = await fetchImpl(url, {
                        signal: controller.signal,
                        headers: { 'User-Agent': SCRYFALL_USER_AGENT, 'Accept': 'image/*' },
                    });
                    if (!response.ok) {
                        if (entry.priority === 'urgent') log('CACHE_ERR', 'Scryfall returned HTTP ' + response.status + ' for ' + url);
                        return { ok: false, status: response.status === 404 ? 404 : 502 };
                    }

                    const totalHeader = response.headers.get('content-length');
                    const encoding = (response.headers.get('content-encoding') || 'identity').trim().toLowerCase();
                    const parsedTotal = totalHeader ? parseInt(totalHeader, 10) : 0;
                    const totalBytes = encoding === 'identity' && Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : 0;
                    let downloadedBytes = 0;
                    const hash = crypto.createHash('sha256');

                    const progressTee = new PassThroughClass();
                    progressTee.on('data', (chunk) => {
                        hash.update(chunk);
                        downloadedBytes += chunk.length;
                        onProgress(downloadedBytes, totalBytes);
                    });

                    const tmpFile = fullPath + '.part';
                    try {
                        await pipeline(ReadableClass.fromWeb(response.body), progressTee, fsSync.createWriteStream(tmpFile), { signal: controller.signal });
                        clearTimer(timeout);
                        if (totalBytes > 0 && downloadedBytes !== totalBytes) throw new Error('Image download size mismatch (expected ' + totalBytes + ', got ' + downloadedBytes + ')');
                    } catch (error) {
                        await fs.unlink(tmpFile).catch(() => {});
                        throw error;
                    }

                    const sha256 = hash.digest('hex');
                    try {
                        await withWriteLock(async () => {
                            await fs.rename(tmpFile, fullPath);
                            await writeChanges({ operation: 'upsert', values: [id, type, face, relPath, downloadedBytes, sha256, now()] });
                        });
                    } catch (error) {
                        await fs.unlink(tmpFile).catch(() => {});
                        throw error;
                    }

                    addHistory('Scryfall Img (' + id.substring(0, 6) + '.../' + face + ')', formatBytes(downloadedBytes));
                    log('CACHE_SUCCESS', 'Cached image ' + relPath + ' (' + formatBytes(downloadedBytes) + ', sha256=' + sha256.substring(0, 12) + '...)');
                    updateCounts();
                    return { ok: true, path: fullPath };
                } finally { clearTimer(timeout); }
            }, { liveRedraw: true });
        } catch (error) {
            log('CACHE_ERR', 'Failed to fetch/cache image ' + id + '/' + type + '/' + face + ': ' + error.message);
            return { ok: false, status: 500, error: error.message };
        } finally {
            release();
        }
    }

    async function queueImagePreload(scryfallId) {
        // Bound speculative work and avoid repeating the same card's queries on every hit.
        if (preloads.has(scryfallId) || preloads.size >= 16) return;
        preloads.add(scryfallId);
        const pending = [];
        try {
            const db = getDb();
            if (!db) return;
            const card = db.prepare('SELECT layout FROM cards WHERE scryfall_id = ?').get(scryfallId);
            const faces = isDoubleFacedLayout(card && card.layout) ? ['front', 'back'] : ['front'];
            const already = new Set(
                db.prepare('SELECT type, face FROM image_cache WHERE scryfall_id = ?').all(scryfallId)
                    .map((row) => row.type + ':' + row.face)
            );

            for (const face of faces) {
                for (const type of IMAGE_TYPES) {
                    if (already.has(type + ':' + face)) continue;
                    pending.push(fetchAndCacheImage(scryfallId, type, face, 'background'));
                }
            }
        } catch (error) {
            log('CACHE_ERR', 'Background image preload failed to queue for ' + scryfallId + ': ' + error.message);
        } finally {
            Promise.allSettled(pending).then(() => preloads.delete(scryfallId));
        }
    }

    return {
        imageTypes: IMAGE_TYPES,
        imageTypeSet: IMAGE_TYPE_SET,
        isDoubleFacedLayout,
        ensureGenericCardBack,
        ensureGenericCardBackPhoto,
        genericCardBackAssetPath,
        recordImageHit,
        evictStaleImage,
        flushImageHits: hitBuffer.flush,
        resetImageHits: hitBuffer.reset,
        closeImageHits: hitBuffer.close,
        fetchAndCacheImage,
        queueImagePreload,
    };
}

module.exports = { createImageCacheService, UPSERT_IMAGE_CACHE_SQL };
