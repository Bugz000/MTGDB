'use strict';

// Upper bound for flat parsed containers. Complex values use exact serialization.
function flatJsonBound(value, limit) {
    const array = Array.isArray(value), keys = array ? null : Object.keys(value);
    const length = array ? value.length : keys.length;
    let size = 2;
    for (let i = 0; i < length; i++) {
        const key = array ? i : keys[i], item = value[key];
        if (item !== null && typeof item === 'object') return Infinity;
        if (!array) size += String(key).length * 6 + 3;
        size += typeof item === 'string' ? item.length * 6 + 2 : 32;
        if (size > limit) return Infinity;
        size++;
    }
    return size;
}

/**
 * Bounded, depth-limited, never-throws serializer. Route any object coming
 * from an untrusted/unbounded upstream payload through here instead of
 * calling JSON.stringify directly: a raw stringify on a sufficiently
 * large/pathological object can exhaust memory or throw a RangeError before
 * a surrounding try/catch runs cleanly. This never throws and never
 * produces more than a small, predictable number of bytes.
 */
function safeStringifyBounded(obj, maxBytes = 8192, parsedFastPath = false) {
    try {
        if (obj === null || obj === undefined) return JSON.stringify(obj);
        if (typeof obj !== 'object') {
            const s = JSON.stringify(obj);
            return s && s.length > maxBytes ? s.substring(0, maxBytes) + '...[TRUNCATED]"' : s;
        }
        const out = {};
        let used = 0;
        for (const key of Object.keys(obj)) {
            if (used >= maxBytes) {
                if (parsedFastPath) return safeStringifyBounded(obj, maxBytes);
                out.__truncated = true; break;
            }
            let val = obj[key];
            if (Array.isArray(val)) {
                if (val.length > 25) {
                    const originalLen = val.length;
                    val = val.slice(0, 25);
                    val.push(`...[${originalLen - 25} more items truncated]`);
                }
            } else if (typeof val === 'string' && val.length > 2000) {
                val = val.substring(0, 2000) + '...[TRUNCATED]';
            } else if (val && typeof val === 'object') {
                try {
                    const nested = {};
                    for (const nk of Object.keys(val).slice(0, 25)) {
                        const nv = val[nk];
                        if (nv === null || nv === undefined) nested[nk] = nv;
                        else if (Array.isArray(nv)) nested[nk] = `[array(${nv.length})]`;
                        else if (typeof nv === 'string' && nv.length > 500) nested[nk] = nv.substring(0, 500) + '...[TRUNCATED]';
                        else if (typeof nv === 'object') nested[nk] = '[nested object]';
                        else nested[nk] = nv;
                    }
                    val = nested;
                } catch (e) { val = '[unserializable nested object]'; }
            }
            const flatBound = parsedFastPath && val && typeof val === 'object' ? flatJsonBound(val, maxBytes - used) : Infinity;
            if (parsedFastPath && (typeof val === 'string' || val === null || typeof val === "number" || typeof val === "boolean")) {
                out[key] = val;
                // A JSON string uses at most six characters per UTF-16 unit.
                // Re-run the exact path if this upper bound reaches the limit.
                used += typeof val === 'string' ? val.length * 6 + 2 : 32;
            } else if (flatBound !== Infinity) {
                out[key] = val;
                used += flatBound;
            } else {
                let valStr;
                try { valStr = JSON.stringify(val); } catch (e) { valStr = '"[unserializable]"'; }
                out[key] = val;
                used += (valStr ? valStr.length : 0);
            }
        }
        const result = JSON.stringify(out);
        return result.length > maxBytes * 2 ? result.substring(0, maxBytes * 2) + '...[TRUNCATED]"}' : result;
    } catch (err) {
        return JSON.stringify({ __serialization_error: true, reason: String((err && err.message) || err) });
    }
}


// Use only for values obtained from JSON.parse, without getters or custom toJSON.
function safeStringifyParsedBounded(obj, maxBytes = 8192) {
    return safeStringifyBounded(obj, maxBytes, true);
}

module.exports = { safeStringifyBounded, safeStringifyParsedBounded };
