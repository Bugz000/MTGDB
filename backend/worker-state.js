'use strict';

function mergeWorkerStats(target, workerStats) {
    Object.assign(target, workerStats || {});
    return target;
}

function addHistoryEntry(history, item, limit) {
    history.unshift(item);
    if (history.length > limit) history.length = limit;
}

module.exports = { mergeWorkerStats, addHistoryEntry };
