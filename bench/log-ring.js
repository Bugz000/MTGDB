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

console.log(JSON.stringify({ benchmark: 'bounded log buffer writes', capacity, writesPerRun: writes, repeats, results: [shiftingArray, circularBuffer] }, null, 2));