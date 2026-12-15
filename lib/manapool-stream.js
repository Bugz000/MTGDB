'use strict';

const { createJsonDataScanner, streamJsonScanner } = require('./json-data-stream');

// Compact catalogs usually start with {"data":[{"url":... . A complete
// JSON.parse validates each candidate boundary. Other shapes use the general
// scanner, including whitespace-heavy files and unusually large records.
function createCompactCatalogScanner(onItem, options = {}) {
    const counts = { scanned: 0, errors: 0, truncated: false, error: null };
    const maxBufferChars = options.maxBufferChars || 4 * 1024 * 1024;
    let pending = '', prefix = false, marker = null, search = 0, failures = 0, scanner = null;

    function visit(value, key) {
        counts.scanned++;
        try { onItem(value, key); } catch (error) {
            counts.errors++;
            if (options.onRecordError) { try { options.onRecordError(error, value); } catch {} }
        }
    }

    function useGeneralScanner() {
        scanner = createJsonDataScanner(visit, options);
        scanner.consume(prefix ? '{"data":[' + pending : pending);
        pending = '';
    }

    function consume(chunk) {
        if (chunk.length > 65536) {
            for (let i = 0; i < chunk.length; i += 65536) consume(chunk.slice(i, i + 65536));
            return;
        }
        if (scanner) return scanner.consume(chunk);
        pending += chunk;
        if (!prefix) {
            const match = /^\s*\{\s*"data"\s*:\s*\[/.exec(pending);
            if (!match) {
                if (pending.length > 4096) useGeneralScanner();
                return;
            }
            pending = pending.slice(match[0].length);
            prefix = true;
        }
        if (!marker) {
            const first = /^\s*\{\s*("(?:[^"\\]|\\[\s\S])*")\s*:/.exec(pending);
            if (!first) {
                if (pending.length > 4096) useGeneralScanner();
                return;
            }
            marker = '},{' + first[1] + ':';
        }
        let position;
        while ((position = pending.indexOf(marker, search)) !== -1) {
            let values;
            try { values = JSON.parse('[' + pending.slice(0, position + 1) + ']'); }
            catch {
                search = position + 1;
                if (++failures >= 32) { useGeneralScanner(); return; }
                continue;
            }
            for (const value of values) visit(value);
            pending = pending.slice(position + 2);
            search = 0;
            failures = 0;
        }
        search = Math.max(search, pending.length - marker.length + 1);
        if (pending.length > maxBufferChars) useGeneralScanner();
    }

    function finish() {
        if (!scanner) useGeneralScanner();
        scanner.finish();
        return counts;
    }
    // A custom member limit must be enforced by the general scanner.
    if (options.maxMemberChars !== undefined) useGeneralScanner();
    return { consume, finish, counts };
}

function streamManapoolData(file, onItem, options = {}) {
    return streamJsonScanner(file, createCompactCatalogScanner(onItem, options), options);
}

module.exports = { createCompactCatalogScanner, streamManapoolData };
