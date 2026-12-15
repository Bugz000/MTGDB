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


// Estimate an upper bound before stringifying parsed data. Large or deeply nested
// values use the exact serializer below instead.
function scalarSize(value) { return typeof value === 'string' ? value.length * 6 + 2 : 32; }
function parsedValueBudget(value, budget, depth = 0) {
    if (depth > 16) return -1;
    budget -= 2;
    if (Array.isArray(value)) {
        for (const item of value) {
            budget -= 1;
            budget = item && typeof item === 'object' ? parsedValueBudget(item, budget, depth + 1) : budget - scalarSize(item);
            if (budget < 0) return -1;
        }
    } else {
        for (const key of Object.keys(value)) {
            budget -= key.length * 6 + 4;
            const item = value[key];
            budget = item && typeof item === 'object' ? parsedValueBudget(item, budget, depth + 1) : budget - scalarSize(item);
            if (budget < 0) return -1;
        }
    }
    return budget;
}
function boundedParsedFast(obj, maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65536) return null;
    try {
        if (!obj || typeof obj !== 'object') return null;
        const keys = Object.keys(obj);
        if (keys.length > 128 || keys.includes('__proto__')) return null;
        const out = {};
        let budget = maxBytes * 4 - 2;
        for (const key of keys) {
            budget -= key.length * 6 + 4;
            if (budget < 0) return null;
            let val = obj[key];
            if (Array.isArray(val)) {
                if (val.length > 25) {
                    const n = val.length;
                    val = val.slice(0, 25);
                    val.push('...[' + (n - 25) + ' more items truncated]');
                }
                budget = parsedValueBudget(val, budget);
            } else if (typeof val === 'string' && val.length > 2000) {
                val = val.substring(0, 2000) + '...[TRUNCATED]';
                budget -= scalarSize(val);
            } else if (val && typeof val === 'object') {
                const nested = {};
                budget -= 2;
                for (const nk of Object.keys(val).slice(0, 25)) {
                    const nv = val[nk];
                    let v;
                    if (nv == null) v = nv;
                    else if (Array.isArray(nv)) v = '[array(' + nv.length + ')]';
                    else if (typeof nv === 'string' && nv.length > 500) v = nv.substring(0, 500) + '...[TRUNCATED]';
                    else if (typeof nv === 'object') v = '[nested object]';
                    else v = nv;
                    nested[nk] = v;
                    budget -= nk.length * 6 + 4 + scalarSize(v);
                }
                val = nested;
            } else budget -= scalarSize(val);
            if (budget < 0) return null;
            out[key] = val;
        }
        const result = JSON.stringify(out);
        return result.length <= maxBytes ? result : null;
    } catch { return null; }
}

// Use only for values obtained from JSON.parse, without getters or custom toJSON.
function safeStringifyParsedBounded(obj, maxBytes = 8192) {
    return boundedParsedFast(obj, maxBytes) ?? safeStringifyBounded(obj, maxBytes, true);
}

module.exports = { safeStringifyBounded, safeStringifyParsedBounded };
