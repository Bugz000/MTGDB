'use strict';

const { randomUUID } = require('node:crypto');

function createLogRing({ capacity = 2000, now = Date.now, instanceId = randomUUID() } = {}) {
    const limit = Math.max(1, Math.floor(Number(capacity) || 1));
    const buffer = new Array(limit);
    let start = 0;
    let size = 0;
    let sequence = 0;

    function push(entry) {
        const value = { ...entry, id: ++sequence, ts: now() };
        const index = size < limit ? (start + size++) % limit : start;
        buffer[index] = value;
        if (size === limit && index === start) start = (start + 1) % limit;
        return value;
    }

    function since(id) {
        const all = id === null || id === undefined || Number.isNaN(id);
        const result = [];
        // IDs are contiguous, even after the circular buffer wraps.
        const firstId = sequence - size + 1;
        const offset = all ? 0 : Math.max(0, Math.min(size, Math.floor(id) - firstId + 1));
        for (let i = offset; i < size; i++) result.push(buffer[(start + i) % limit]);
        return result;
    }

    return {
        push,
        since,
        instanceId,
        get seq() { return sequence; },
        get firstId() { return sequence - size + 1; },
    };
}

module.exports = { createLogRing };