'use strict';

const { performance } = require('node:perf_hooks');
const { mapScryfallCardToRow } = require('../backend/card-mapping');

const cardsPerRun = Number(process.env.BENCH_CARDS) || 5000;
const repeats = Number(process.env.BENCH_REPEATS) || 5;
const card = {
    oracle_id: '00000000-0000-4000-8000-000000000001',
    illustration_id: '00000000-0000-4000-8000-000000000002',
    name: 'Benchmark Mage',
    set: 'tst',
    set_name: 'Test Set',
    type_line: 'Creature — Wizard',
    mana_cost: '{1}{U}',
    cmc: 2,
    colors: ['U'],
    color_identity: ['U'],
    oracle_text: 'When this creature enters the battlefield, draw a card.',
    keywords: ['Flying'],
    legalities: { standard: 'legal', pioneer: 'legal', modern: 'legal', commander: 'legal' },
    prices: { usd: '1.25', usd_foil: '4.50', eur: '1.10' },
    foil: true,
    nonfoil: true,
    released_at: '2026-01-01',
};

const cards = Array.from({ length: cardsPerRun }, (_, index) => ({ ...card, id: `card-${index}` }));
for (let warmup = 0; warmup < 2; warmup++) {
    for (const input of cards) mapScryfallCardToRow(input, 'bench');
}
const samples = [];
for (let run = 0; run < repeats; run++) {
    const startedAt = performance.now();
    for (const input of cards) mapScryfallCardToRow(input, 'bench');
    const elapsedMs = performance.now() - startedAt;
    samples.push({ elapsedMs, cardsPerSecond: cardsPerRun / elapsedMs * 1000 });
}
const sorted = samples.map((sample) => sample.cardsPerSecond).sort((a, b) => a - b);
console.log(JSON.stringify({
    benchmark: 'Scryfall card row mapping (synthetic, no database)',
    cardsPerRun,
    repeats,
    samples,
    medianCardsPerSecond: Math.round(sorted[Math.floor(sorted.length / 2)]),
}, null, 2));
