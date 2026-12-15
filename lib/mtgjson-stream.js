'use strict';

const { createJsonDataScanner, streamJsonScanner } = require('./json-data-stream');

// MTGJSON stores cards inside each set in the root data object.
function createMtgjsonScanner(onItem, { onRecordError = null, ...options } = {}) {
    const counts = { scanned: 0, errors: 0, truncated: false, error: null };
    const scanner = createJsonDataScanner(value => {
        const cards = value && typeof value === 'object' && value.cards;
        if (!cards || typeof cards !== 'object') return;
        for (const card of Object.values(cards)) {
            counts.scanned++;
            try { onItem(card); } catch (error) {
                counts.errors++;
                if (onRecordError) { try { onRecordError(error, card); } catch {} }
            }
        }
    }, options);
    return { consume: scanner.consume, finish() { scanner.finish(); return counts; }, counts };
}

function streamMtgjsonCards(file, onItem, options = {}) {
    return streamJsonScanner(file, createMtgjsonScanner(onItem, options), options);
}

module.exports = { createMtgjsonScanner, streamMtgjsonCards };
