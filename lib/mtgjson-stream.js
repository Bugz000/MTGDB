'use strict';

const { createJsonDataScanner, streamJsonScanner } = require('./json-data-stream');

// MTGJSON stores cards inside each set in the root data object. Compact
// archives can be framed by validating whole sets with the native JSON parser.
function createMtgjsonScanner(onItem, options = {}) {
    const counts = { scanned: 0, errors: 0, truncated: false, error: null };
    const maxBufferChars = options.maxBufferChars || 64 * 1024 * 1024;
    let pending = '', prefix = false, first = true, search = 0, failures = 0, scanner = null;

    function visitSet(value) {
        const cards = value && typeof value === 'object' && value.cards;
        if (!cards || typeof cards !== 'object') return;
        for (const card of Object.values(cards)) {
            counts.scanned++;
            try { onItem(card); } catch (error) {
                counts.errors++;
                if (options.onRecordError) { try { options.onRecordError(error, card); } catch {} }
            }
        }
    }

    function useGeneralScanner() {
        scanner = createJsonDataScanner(visitSet, options);
        scanner.consume(prefix ? '{"data":{' + pending : pending);
        pending = '';
    }

    function consume(chunk) {
        if (chunk.length > 1048576) {
            for (let i = 0; i < chunk.length; i += 1048576) consume(chunk.slice(i, i + 1048576));
            return;
        }
        if (scanner) return scanner.consume(chunk);
        pending += chunk;
        if (!prefix) {
            const position = pending.indexOf('"data":{');
            if (position < 0) {
                if (pending.length > 65536) useGeneralScanner();
                return;
            }
            const end = position + 8;
            try {
                const head = JSON.parse(pending.slice(0, end) + '}}');
                if (!head.data || Array.isArray(head.data) || typeof head.data !== 'object') throw new Error();
            } catch {
                useGeneralScanner();
                return;
            }
            pending = pending.slice(end);
            prefix = true;
        }
        if (first) {
            if (!/^"[A-Z0-9_]{2,16}":\{/.test(pending)) {
                if (pending.length > 24) useGeneralScanner();
                return;
            }
            first = false;
        }
        let position;
        while ((position = pending.indexOf('},"', search)) !== -1) {
            if (pending.length - position < 22) { search = position; break; }
            if (!/^"[A-Z0-9_]{2,16}":\{/.test(pending.slice(position + 2, position + 22))) {
                search = position + 2;
                continue;
            }
            let values;
            try {
                values = JSON.parse('{' + pending.slice(0, position + 1) + '}');
            } catch {
                search = position + 3;
                if (++failures >= 32) { useGeneralScanner(); return; }
                continue;
            }
            const keys = Object.keys(values);
            if (keys.length !== 1) { useGeneralScanner(); return; }
            visitSet(values[keys[0]]);
            pending = pending.slice(position + 2);
            search = 0;
            failures = 0;
        }
        search = Math.max(search, pending.length - 24);
        if (pending.length > maxBufferChars) useGeneralScanner();
    }

    function finish() {
        if (!scanner) useGeneralScanner();
        scanner.finish();
        return counts;
    }

    // Explicit limits and comparison runs use the general scanner throughout.
    if (options.compact === false || options.maxMemberChars !== undefined) useGeneralScanner();
    return { consume, finish, counts };
}

function streamMtgjsonCards(file, onItem, options = {}) {
    const streamOptions = options.compact === false ? options : { chunkSize: 2 * 1024 * 1024, utf8Decoder: true, ...options };
    return streamJsonScanner(file, createMtgjsonScanner(onItem, options), streamOptions);
}

module.exports = { createMtgjsonScanner, streamMtgjsonCards };
