'use strict';

const { performance } = require('node:perf_hooks');
const { createLogRing } = require('../backend/log-ring');

const capacity = 2000;
const writes = Number(process.env.BENCH_WRITES || 50_000);
const repeats = 5;

function measure(name, write) {
    const samples = [];
    for (let run = 0; run < repeats; run++) {
        const start = performance.now();
        write();
        const elapsedMs = performance.now() - start;
        samples.push({ elapsedMs, writesPerSecond: Math.round((writes / elapsedMs) * 1000) });
    }
    return { name, samples, medianWritesPerSecond: samples.map((x) => x.writesPerSecond).sort((a, b) => a - b)[Math.floor(repeats / 2)] };
}

const shiftingArray = measure('array-push-splice', () => {
    const entries = [];
    let id = 0;
    for (let i = 0; i < writes; i++) {
        entries.push({ id: ++id });
        if (entries.length > capacity) entries.splice(0, entries.length - capacity);
    }
});
const circularBuffer = measure('circular-buffer', () => {
    const ring = createLogRing({ capacity });
    for (let i = 0; i < writes; i++) ring.push({ msg: String(i) });
});

const ring = createLogRing({ capacity });
for (let i = 0; i < capacity; i++) ring.push({ msg: String(i) });
const entries = ring.since(null);
const reads = 10000;
function measureReads(read) {
    const start = performance.now();
    for (let i = 0; i < reads; i++) if (read().length) throw new Error('Unexpected new entries.');
    return +(performance.now() - start).toFixed(2);
}
const incrementalReads = {
    scanMs: measureReads(() => { const result = []; for (const entry of entries) if (entry.id > capacity) result.push(entry); return result; }),
    indexedMs: measureReads(() => ring.since(ring.seq)),
};
console.log(JSON.stringify({ benchmark: 'bounded log buffer', capacity, writesPerRun: writes, repeats, results: [shiftingArray, circularBuffer], reads, incrementalReads }, null, 2));