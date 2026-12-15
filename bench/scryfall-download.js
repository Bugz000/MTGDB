'use strict';

const { performance } = require('node:perf_hooks');
const { SCRYFALL_USER_AGENT } = require('../backend/scryfall-card-client');

async function downloadScryfallArchives({
    fetchImpl = globalThis.fetch,
    downloadAtomic,
    listingUrl,
    archives,
    timeoutMs,
    onProgress = null,
}) {
    if (typeof downloadAtomic !== 'function') throw new TypeError('downloadAtomic is required');
    if (!Array.isArray(archives) || archives.length === 0) throw new TypeError('archives must be a non-empty array');

    const listingStartedAt = performance.now();
    const response = await fetchImpl(listingUrl, {
        headers: { 'User-Agent': SCRYFALL_USER_AGENT, 'Accept': 'application/json' },
    });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' fetching Scryfall bulk-data listing');
    const listing = await response.json();
    const listingSeconds = (performance.now() - listingStartedAt) / 1000;
    const downloads = [];
    const downloadStartedAt = performance.now();

    for (const archive of archives) {
        const entry = Array.isArray(listing.data)
            ? listing.data.find((item) => item.type === archive.type)
            : null;
        if (!entry) throw new Error('No Scryfall bulk-data entry found for type "' + archive.type + '"');
        if (!entry.jsonl_download_uri) throw new Error('Scryfall bulk-data entry "' + archive.type + '" has no JSONL download URI');

        const startedAt = performance.now();
        const result = await downloadAtomic(entry.jsonl_download_uri, archive.path, {
            timeoutMs,
            onProgress: onProgress ? (bytes, total) => onProgress(archive, bytes, total) : null,
        });
        if (!Number.isSafeInteger(result.bytes) || result.bytes <= 0) {
            throw new Error('Scryfall download returned an invalid byte count for ' + archive.type);
        }
        if (typeof result.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(result.sha256)) {
            throw new Error('Scryfall download returned an invalid streamed SHA256 for ' + archive.type);
        }
        downloads.push({
            type: archive.type,
            fileName: archive.fileName,
            bytes: result.bytes,
            sha256: result.sha256,
            seconds: Number(((performance.now() - startedAt) / 1000).toFixed(2)),
        });
    }

    return {
        listingSeconds: Number(listingSeconds.toFixed(2)),
        downloadSeconds: Number(((performance.now() - downloadStartedAt) / 1000).toFixed(2)),
        downloads,
    };
}

module.exports = { downloadScryfallArchives };
