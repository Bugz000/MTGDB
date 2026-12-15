'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

// Stream the root and data objects one member at a time. Native JSON.parse handles
// each set, while the scanner only finds its boundary across UTF-8 chunks.
function createMtgjsonScanner(onItem, { onRecordError = null, maxMemberChars = 128 * 1024 * 1024 } = {}) {
    const counts = { scanned: 0, errors: 0, truncated: false, error: null };
    const frames = [];
    const tokens = /["\\{}\[\],]/g;
    let state = 'start', capture = null, sawData = false;

    function complete(raw, kind) {
        const value = JSON.parse(raw);
        const frame = frames[frames.length - 1];
        if (kind === 'key') {
            frame.key = value;
            state = 'colon';
        } else {
            if (frame.kind === 'data' && value && typeof value === 'object') {
                const cards = value.cards;
                if (cards && typeof cards === 'object') {
                    for (const card of Object.values(cards)) {
                        counts.scanned++;
                        try { onItem(card); } catch (error) {
                            counts.errors++;
                            if (onRecordError) { try { onRecordError(error, card); } catch {} }
                        }
                    }
                }
            }
            state = 'after';
        }
    }

    function consume(chunk) {
        let i = 0;
        while (i < chunk.length) {
            if (capture) {
                const start = i;
                if (capture.escape) { i++; capture.escape = false; }
                let end = -1, inclusive = true;
                tokens.lastIndex = i;
                let token;
                while ((token = tokens.exec(chunk))) {
                    const c = token[0], pos = token.index;
                    if (capture.inString) {
                        if (c === '\\') {
                            if (pos + 1 === chunk.length) { capture.escape = true; i = chunk.length; break; }
                            tokens.lastIndex = pos + 2;
                        } else if (c === '"') {
                            capture.inString = false;
                            if (capture.depth === 0) { end = pos + 1; break; }
                        }
                    } else if (c === '"') {
                        capture.inString = true;
                    } else if (c === '{' || c === '[') {
                        capture.depth++;
                    } else if (c === '}' || c === ']') {
                        if (capture.depth === 0) { end = pos; inclusive = false; break; }
                        if (--capture.depth === 0) { end = pos + 1; break; }
                    } else if (c === ',' && capture.depth === 0) {
                        end = pos; inclusive = false; break;
                    }
                }
                const stop = end < 0 ? chunk.length : end;
                const piece = chunk.slice(start, stop);
                capture.length += piece.length;
                if (capture.length > maxMemberChars) throw new Error('MTGJSON member exceeds size limit');
                capture.parts.push(piece);
                if (end < 0) { i = chunk.length; continue; }
                const raw = capture.parts.join(''), kind = capture.kind;
                capture = null;
                i = stop;
                complete(raw, kind);
                continue;
            }
            const c = chunk[i];
            if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
            if (state === 'start') {
                if (c !== '{') throw new Error('Expected MTGJSON root object');
                frames.push({ kind: 'root' }); state = 'firstKey'; i++; continue;
            }
            if (state === 'firstValue') {
                if (c === ']') { frames.pop(); state = 'after'; i++; continue; }
                state = 'value'; continue;
            }
            if (state === 'firstKey' || state === 'key') {
                if (c === '}' && state === 'firstKey') {
                    frames.pop(); state = frames.length ? 'after' : 'done'; i++; continue;
                }
                if (c !== '"') throw new Error('Expected MTGJSON object key');
                capture = { kind: 'key', depth: 0, inString: false, escape: false, parts: [], length: 0 };
                continue;
            }
            if (state === 'colon') {
                if (c !== ':') throw new Error('Expected colon after MTGJSON key');
                state = 'value'; i++; continue;
            }
            if (state === 'value') {
                const frame = frames[frames.length - 1];
                if (frame.kind === 'root' && frame.key === 'data') {
                    if (c !== '{' && c !== '[') throw new Error('Expected MTGJSON data object or array');
                    sawData = true;
                    frames.push({ kind: 'data', array: c === '[' }); state = c === '[' ? 'firstValue' : 'firstKey'; i++; continue;
                }
                capture = { kind: 'value', depth: 0, inString: false, escape: false, parts: [], length: 0 };
                continue;
            }
            if (state === 'after') {
                const frame = frames[frames.length - 1];
                if (c === ',') { state = frame.array ? 'value' : 'key'; i++; continue; }
                if (c === (frame.array ? ']' : '}')) { frames.pop(); state = frames.length ? 'after' : 'done'; i++; continue; }
                throw new Error('Expected comma or end of MTGJSON object');
            }
            throw new Error('Unexpected content after MTGJSON root');
        }
    }
    function finish() {
        if (capture || state !== 'done' || !sawData) throw new Error('Incomplete MTGJSON document');
        return counts;
    }
    return { consume, finish };
}

async function streamMtgjsonCards(file, onItem, { gunzip = file.toLowerCase().endsWith('.gz'), ...options } = {}) {
    const scanner = createMtgjsonScanner(onItem, options);
    const consume = async readable => {
        readable.setEncoding('utf8');
        for await (const chunk of readable) scanner.consume(chunk);
        return scanner.finish();
    };
    const source = fs.createReadStream(file);
    return gunzip ? pipeline(source, zlib.createGunzip(), consume) : pipeline(source, consume);
}

module.exports = { createMtgjsonScanner, streamMtgjsonCards };
