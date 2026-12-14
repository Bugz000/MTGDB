'use strict';

function createTransferMonitor({ formatBytes, onChange = null }) {
    const active = new Map();
    const notify = () => {
        try { onChange?.(); } catch (error) { /* observers cannot break transfers */ }
    };

    function begin(key, name, { liveRedraw = false } = {}) {
        active.set(key, { name, percent: 0, bytes: 0, totalBytes: 0, detail: 'Connecting...' });
        notify();
        return (downloaded, total) => {
            const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
            const detail = total > 0 ? `${formatBytes(downloaded)} / ${formatBytes(total)}` : formatBytes(downloaded);
            active.set(key, { name, percent, bytes: downloaded, totalBytes: total, detail });
            if (liveRedraw) notify();
        };
    }

    function end(key) {
        if (active.delete(key)) notify();
    }

    async function run(key, name, fn, options = {}) {
        const onProgress = begin(key, name, options);
        try { return await fn(onProgress); } finally { end(key); }
    }

    return {
        get size() { return active.size; },
        entries: () => active.entries(),
        has: (key) => active.has(key),
        begin,
        end,
        run,
    };
}

module.exports = { createTransferMonitor };