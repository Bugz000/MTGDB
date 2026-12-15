'use strict';

function applyBenchmarkPageSize(db) {
    const size = Number(process.env.MTG_BENCH_PAGE_SIZE || 16384);
    if (![4096, 8192, 16384, 32768].includes(size)) throw new Error('Invalid MTG_BENCH_PAGE_SIZE');
    db.pragma('page_size = ' + size);
}

module.exports = { applyBenchmarkPageSize };
