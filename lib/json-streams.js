'use strict';

const fsSync = require('fs');
const path = require('path');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
const JSONStream = require('JSONStream');

function settleOnce(resolve, reject) {
    let settled = false;
    return {
        resolve: (v) => { if (!settled) { settled = true; resolve(v); } },
        reject: (e) => { if (!settled) { settled = true; reject(e); } },
        get done() { return settled; },
    };
}

/**
 * Races a promise against a timeout so no single async operation can hang
 * forever. On timeout it rejects with a labelled error; it does NOT cancel
 * the underlying work (Node has no universal cancellation primitive), so
 * treat a timeout as "stop waiting and move on", not "that definitely
 * stopped running".
 */

/**
 * Streams a (optionally gzipped) JSON file through JSONStream at `jsonPath`,
 * calling `onItem(item, stream)` per match. Replaces five hand-rolled
 * copies of the same stream-to-Promise bridge.
 *
 * CRITICAL — this is the central enforcement of the "nothing throws out of
 * a stream callback" rule. A record-level throw escaping a JSONStream
 * 'data' handler silently kills the stream's internal read loop WITHOUT
 * ever firing 'error' or 'end', leaving the enclosing Promise pending
 * forever. That is a real, documented hang this project has already hit
 * once. Every call site gets the protection for free by using this.
 *
 * `tolerant: true` resolves with partial counts on a parser/decompression
 * error (right for scanning a possibly-truncated local archive); the
 * default rejects (right for ingesting a payload we just verified).
 * Resolves { scanned, errors, truncated }.
 */
function streamJsonPath(filePath, jsonPath, onItem, { gunzip = false, tolerant = false, onRecordError = null } = {}) {
    return new Promise((resolve, reject) => {
        const settle = settleOnce(resolve, reject);
        const counts = { scanned: 0, errors: 0, truncated: false, error: null };
        const finishPartial = (err) => {
            counts.truncated = true;
            counts.error = (err && err.message) || String(err || 'stream did not end cleanly');
            settle.resolve(counts);
        };

        let source;
        try { source = fsSync.createReadStream(filePath); } catch (e) { return settle.reject(e); }
        const parser = JSONStream.parse(jsonPath);

        parser.on('data', (item) => {
            try {
                counts.scanned++;
                onItem(item, source, counts);
            } catch (err) {
                counts.errors++;
                if (onRecordError) { try { onRecordError(err, item); } catch (e) { /* reporting must not break the stream */ } }
            }
        });
        parser.on('end', () => settle.resolve(counts));
        parser.on('error', (err) => (tolerant ? finishPartial(err) : settle.reject(err)));
        source.on('error', (err) => (tolerant ? finishPartial(err) : settle.reject(err)));

        if (gunzip) {
            const gz = zlib.createGunzip();
            gz.on('error', (err) => {
                const wrapped = new Error(`Decompression failed for ${path.basename(filePath)} (archive may be truncated): ${err.message}`);
                return tolerant ? finishPartial(wrapped) : settle.reject(wrapped);
            });
            source.pipe(gz).pipe(parser);
        } else {
            source.pipe(parser);
        }
    });
}

/**
 * Streams gzipped newline-delimited JSON (.jsonl.gz), calling
 * `onObject(obj, reader, rawLine)` per line. Call `reader.close()` to stop.
 * Same no-throw-escapes guarantee as
 * streamJsonPath. A malformed line is counted and skipped; a callback that
 * throws is counted separately, so one bad record can never abort the file.
 * Truncated gzip resolves with `truncated: true` rather than hanging.
 * Resolves { processed, malformed, callbackErrors, truncated }.
 */
function streamJsonlGz(gzPath, onObject, { onRecordError = null } = {}) {
    return new Promise((resolve, reject) => {
        const settle = settleOnce(resolve, reject);
        const counts = { processed: 0, malformed: 0, callbackErrors: 0, truncated: false };
        let pending = '';
        let closed = false;
        try {
            const fileStream = fsSync.createReadStream(gzPath, { highWaterMark: 256 * 1024 });
            const gunzip = zlib.createGunzip({ chunkSize: 64 * 1024 });
            const decoder = new StringDecoder('utf8');
            const reader = {
                close() {
                    if (closed) return;
                    closed = true;
                    pending = '';
                    fileStream.destroy();
                    gunzip.destroy();
                    settle.resolve(counts);
                },
            };

            const processLine = (line) => {
                const trimmed = line.trim();
                if (!trimmed || closed) return;
                let obj;
                try { obj = JSON.parse(trimmed); } catch (e) { counts.malformed++; return; }
                try {
                    onObject(obj, reader, trimmed);
                    counts.processed++;
                } catch (err) {
                    counts.callbackErrors++;
                    if (onRecordError) { try { onRecordError(err, obj); } catch (e) { /* reporting must not break the stream */ } }
                }
            };

            const processText = (text) => {
                pending += text;
                let start = 0;
                let newline;
                while (!closed && (newline = pending.indexOf('\n', start)) !== -1) {
                    processLine(pending.slice(start, newline));
                    start = newline + 1;
                }
                if (closed) pending = '';
                else if (start) pending = pending.slice(start);
            };

            fileStream.on('error', (error) => { gunzip.destroy(); settle.reject(error); });
            gunzip.on('data', (chunk) => processText(decoder.write(chunk)));
            gunzip.on('end', () => {
                processText(decoder.end());
                if (pending) processLine(pending);
                settle.resolve(counts);
            });
            gunzip.on('error', () => {
                if (closed) return;
                counts.truncated = true;
                fileStream.destroy();
                settle.resolve(counts);
            });
            fileStream.pipe(gunzip);
        } catch (e) { return settle.reject(e); }
    });
}

module.exports = { streamJsonPath, streamJsonlGz };
