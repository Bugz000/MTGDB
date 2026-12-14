'use strict';

function createLogRing({ capacity = 2000, now = Date.now } = {}) {
    const limit = Math.max(1, Math.floor(Number(capacity) || 1));
    const buffer = new Array(limit);
    let start = 0;
    let size = 0;
    let sequence = 0;

    function push(entry) {
        const value = { id: ++sequence, ts: now(), ...entry };
        const index = size < limit ? (start + size++) % limit : start;
        buffer[index] = value;
        if (size === limit && index === start) start = (start + 1) % limit;
        return value;
    }

    function since(id) {
        const all = id === null || id === undefined || Number.isNaN(id);
        const result = [];
        for (let i = 0; i < size; i++) {
            const entry = buffer[(start + i) % limit];
            if (all || entry.id > id) result.push(entry);
        }
        return result;
    }

    return {
        push,
        since,
        get seq() { return sequence; },
    };
}

module.exports = { createLogRing };