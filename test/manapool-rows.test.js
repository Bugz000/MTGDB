'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { expandManapoolEntryToRows } = require('../lib/manapool-rows');
const { safeStringifyBounded } = require('../lib/safe-json');

const CARD_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_DATE = '2026-12-12';

test('recent sales normalize fields and keep identical transactions distinct on replay', () => {
    const sale = { created_at: '2026-12-12T12:34:56.000Z', price: 125, quantity: 2 };
    const entry = {
        price_cents_nm: 999,
        variants: [{
            product_id: 'product-1',
            condition_id: 'NM',
            finish_id: 'FO',
            language_id: 'JP',
            recent_sales: [sale, { ...sale }],
        }],
    };
    const first = expandManapoolEntryToRows(CARD_ID, entry, SOURCE_DATE);
    const replay = expandManapoolEntryToRows(CARD_ID, entry, SOURCE_DATE);
    assert.equal(first.length, 2);
    assert.deepEqual(first.map((row) => row.id), replay.map((row) => row.id));
    assert.notEqual(first[0].id, first[1].id);
    assert.equal(first[0].scryfall_id, CARD_ID);
    assert.equal(first[0].date, Date.parse(sale.created_at));
    assert.equal(first[0].price, 1.25);
    assert.equal(first[0].condition, 'Near Mint');
    assert.equal(first[0].foil, 1);
    assert.equal(first[0].language, 'JP');
    assert.equal(first[0].quantity, 2);
    assert.equal(first[0].source_date, SOURCE_DATE);
    assert.deepEqual(JSON.parse(first[0].raw_data).sale, sale);
});

test('malformed recent-sales records are skipped without aborting valid rows', () => {
    const rows = expandManapoolEntryToRows(CARD_ID, {
        variants: [{
            condition_id: 'LP',
            recent_sales: [null, {}, { created_at: '2026-12-12T00:00:00Z', price: 0 }, { created_at: '2026-12-12T00:00:00Z', price: 50 }],
        }],
    }, SOURCE_DATE);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].condition, 'Lightly Played');
    assert.equal(rows[0].price, 0.5);
    assert.equal(rows[0].quantity, 1);
});

test('entries without valid recent sales fall back to positive numeric price fields', () => {
    const entry = {
        available_quantity: 3,
        price_cents_nm: 250,
        price_cents_lp_plus: 0,
        price_cents_nm_foil: 420,
        price_cents_foil: '500',
        variants: [{ recent_sales: [{ price: -1 }] }],
    };
    const rows = expandManapoolEntryToRows(CARD_ID, entry, SOURCE_DATE);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.condition), ['NM', 'NM']);
    assert.deepEqual(rows.map((row) => row.foil), [0, 1]);
    assert.deepEqual(rows.map((row) => row.price), [2.5, 4.2]);
    assert.deepEqual(rows.map((row) => row.date), [Date.parse(`${SOURCE_DATE}T00:00:00.000Z`), Date.parse(`${SOURCE_DATE}T00:00:00.000Z`)]);
    assert.deepEqual(rows.map((row) => row.quantity), [3, 3]);
    assert.deepEqual(rows.map((row) => row.id), expandManapoolEntryToRows(CARD_ID, entry, SOURCE_DATE).map((row) => row.id));
});

test('bounded JSON serialization caps large objects', () => {
    const value = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`field${index}`, 'x'.repeat(2000)]));
    const serialized = safeStringifyBounded(value, 1024);
    assert.ok(serialized.length <= 2048);
    assert.match(serialized, /__truncated/);
});

test('bounded JSON serialization converts proxy failures into an error record', () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error('enumeration failed'); } });
    assert.deepEqual(JSON.parse(safeStringifyBounded(hostile)), {
        __serialization_error: true,
        reason: 'enumeration failed',
    });
});

test('recent sale IDs and raw data retain the original serialization and join format', () => {
    const crypto = require('node:crypto');
    const sales = [
        { price: 123, quantity: 2 },
        { created_at: null, price: 123, quantity: 2 },
        { created_at: '2026-12-12T12:00:00Z', price: '125', quantity: '3' },
        { created_at: '2026-12-12T12:00:00Z', price: '125', quantity: '3' },
    ];
    const variant = { product_id: 42, condition_id: 'NM', finish_id: 'FO', recent_sales: sales };
    const rows = expandManapoolEntryToRows(CARD_ID, { variants: [variant] }, SOURCE_DATE);
    assert.equal(rows.length, sales.length);
    for (let i = 0; i < rows.length; i++) {
        const sale = sales[i], quantity = Number(sale.quantity) || 1;
        const occurrence = i === 3 ? 1 : 0;
        const expectedId = crypto.createHash('md5').update([CARD_ID, 42, sale.created_at, Number(sale.price), quantity, occurrence].join('-')).digest('hex');
        assert.equal(rows[i].id, expectedId);
        assert.equal(rows[i].raw_data, safeStringifyBounded({
            variant_product_id: 42, condition_id: 'NM', finish_id: 'FO', language_id: 'EN', sale,
        }, 8192));
    }
});
