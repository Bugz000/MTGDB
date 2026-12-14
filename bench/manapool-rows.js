'use strict';

const { performance } = require('node:perf_hooks');
const { expandManapoolEntryToRows } = require('../backend/manapool-rows');

const entriesPerRun = Number(process.env.BENCH_ENTRIES) || 5000;
const repeats = Number(process.env.BENCH_REPEATS) || 5;
const recentSales = Array.from({ length: 4 }, (_, index) => ({
    created_at: `2026-12-12T12:0${index}:00.000Z`,
    price: 125 + index * 10,
    quantity: 1 + (index % 2),
}));
const entry = {
    variants: [{ product_id: 'benchmark-product', condition_id: 'NM', finish_id: 'FO', language_id: 'EN', recent_sales: recentSales }],
};

const cardIds = Array.from({ length: entriesPerRun }, (_, index) => `card-${index}`);
for (let warmup = 0; warmup < 2; warmup++) {
    for (const cardId of cardIds) expandManapoolEntryToRows(cardId, entry, '2026-12-12');
}

const samples = [];
for (let run = 0; run < repeats; run++) {
    let rowCount = 0;
    const startedAt = performance.now();
    for (const cardId of cardIds) {
        rowCount += expandManapoolEntryToRows(cardId, entry, '2026-12-12').length;
    }
    const elapsedMs = performance.now() - startedAt;
    samples.push({ elapsedMs, rows: rowCount, rowsPerSecond: rowCount / elapsedMs * 1000 });
}

const sorted = samples.map((sample) => sample.rowsPerSecond).sort((a, b) => a - b);
console.log(JSON.stringify({
    benchmark: 'ManaPool row normalization (synthetic, no database)',
    entriesPerRun,
    salesPerEntry: recentSales.length,
    repeats,
    samples,
    medianRowsPerSecond: Math.round(sorted[Math.floor(sorted.length / 2)]),
}, null, 2));
