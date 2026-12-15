'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

// Frame members of the root data object or array across UTF-8 chunks.
// Native JSON.parse handles each complete member.
function createJsonDataScanner(onItem, { onRecordError = null, maxMemberChars = 128 * 1024 * 1024 } = {}) {
    const counts = { scanned: 0, errors: 0, truncated: false, error: null };
    const frames = [];
    const outerTokens = /"(?:[^"\\]|\\[\s\S])*"|["{}\[\],]/g;
    const stringTokens = /["\\]/g;
    let state = 'start', capture = null, sawData = false;

    function complete(raw, kind) {
        const value = JSON.parse(raw);
        const frame = frames[frames.length - 1];
        if (kind === 'key') {
            frame.key = value;
            state = 'colon';
        } else {
            if (frame.kind === 'data') {
                counts.scanned++;
                try { onItem(value, frame.key); } catch (error) {
                    counts.errors++;
                    if (onRecordError) { try { onRecordError(error, value); } catch {} }
                }
            }
            state = 'after';
        }
    }

    function consume(chunk) {
        // Bound regex work even when a caller supplies a very large chunk.
        if (chunk.length > 65536) {
            for (let i = 0; i < chunk.length; i += 65536) consume(chunk.slice(i, i + 65536));
            return;
        }
        let i = 0;
        while (i < chunk.length) {
            if (capture) {
                const start = i;
                let end = -1;
                if (capture.escape) { i++; capture.escape = false; }
                let active = capture.inString ? stringTokens : outerTokens;
                active.lastIndex = i;
                let token;
                while ((token = active.exec(chunk))) {
                    const c = token[0], pos = token.index;
                    if (capture.inString) {
                        if (c === '\\') {
                            if (pos + 1 === chunk.length) { capture.escape = true; break; }
                            active.lastIndex = pos + 2;
                        } else if (c === '"') {
                            capture.inString = false;
                            if (capture.depth === 0) { end = pos + 1; break; }
                            active = outerTokens; active.lastIndex = pos + 1;
                        }
                    } else if (c[0] === '"') {
                        if (c.length > 1) {
                            if (capture.depth === 0) { end = pos + c.length; break; }
                        } else {
                            capture.inString = true;
                            active = stringTokens; active.lastIndex = pos + 1;
                        }
                    } else if (c === '{' || c === '[') {
                        capture.depth++;
                    } else if (c === '}' || c === ']') {
                        if (capture.depth === 0) { end = pos; break; }
                        if (--capture.depth === 0) { end = pos + 1; break; }
                    } else if (c === ',' && capture.depth === 0) {
                        end = pos; break;
                    }
                }
                const stop = end < 0 ? chunk.length : end;
                const piece = chunk.slice(start, stop);
                capture.length += piece.length;
                if (capture.length > maxMemberChars) throw new Error('JSON member exceeds size limit');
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
                if (c !== '{') throw new Error('Expected JSON root object');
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
                if (c !== '"') throw new Error('Expected JSON object key');
                capture = { kind: 'key', depth: 0, inString: false, escape: false, parts: [], length: 0 };
                continue;
            }
            if (state === 'colon') {
                if (c !== ':') throw new Error('Expected colon after JSON key');
                state = 'value'; i++; continue;
            }
            if (state === 'value') {
                const frame = frames[frames.length - 1];
                if (frame.kind === 'root' && frame.key === 'data') {
                    if (c !== '{' && c !== '[') throw new Error('Expected JSON data object or array');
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
                throw new Error('Expected comma or end of JSON object');
            }
            throw new Error('Unexpected content after JSON root');
        }
    }
    function finish() {
        if (capture || state !== 'done' || !sawData) throw new Error('Incomplete JSON document');
        return counts;
    }
    return { consume, finish, counts };
}

async function streamJsonScanner(file, scanner, { gunzip = file.toLowerCase().endsWith('.gz'), tolerant = false, chunkSize, utf8Decoder = false } = {}) {
    const consume = async readable => {
        if (utf8Decoder) {
            const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
            for await (const chunk of readable) {
                const text = decoder.decode(chunk, { stream: true });
                if (text) scanner.consume(text);
            }
            const tail = decoder.decode();
            if (tail) scanner.consume(tail);
        } else {
            readable.setEncoding('utf8');
            for await (const chunk of readable) scanner.consume(chunk);
        }
        return scanner.finish();
    };
    try {
        const source = fs.createReadStream(file, chunkSize ? { highWaterMark: chunkSize } : undefined);
        return await (gunzip ? pipeline(source, zlib.createGunzip(chunkSize ? { chunkSize } : undefined), consume) : pipeline(source, consume));
    } catch (error) {
        if (!tolerant) throw error;
        return { ...scanner.counts, truncated: true, error: error.message };
    }
}
function streamJsonData(file, onItem, options = {}) {
    return streamJsonScanner(file, createJsonDataScanner(onItem, options), options);
}
module.exports = { createJsonDataScanner, streamJsonScanner, streamJsonData };
