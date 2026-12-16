'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    UPSERT_FROM_MTGJSON_SQL,
    UPSERT_FROM_SCRYFALL_SQL,
    mapMtgjsonCardToRow,
    mapScryfallCardToRow,
    deriveMetadataTags,
} = require('../lib/card-mapping');

const ID = '00000000-0000-4000-8000-000000000001';

test('MTGJSON mapping selects latest paper prices and keeps source fields', () => {
    const card = {
        identifiers: { scryfallId: ID },
        uuid: 'mtgjson-uuid',
        name: 'Blue Card',
        setCode: 'ABC',
        setName: 'Alpha',
        number: '17',
        rarity: 'rare',
        type: 'Creature — Wizard',
        manaCost: '{1}{U}',
        manaValue: 2,
        colors: ['U'],
        prices: { paper: { tcgplayer: { retail: {
            normal: { '2025-01-01': 1.25, '2025-01-03': 2.5 },
            foil: { '2025-01-02': 4.75 },
        } }, cardkingdom: { retail: { normal: { '2025-01-03': 9 } } } } },
        text: 'Draw a card.',
    };
    const before = Date.now();
    const row = mapMtgjsonCardToRow(card, 'mtgjson-sync');
    assert.equal(row.scryfall_id, ID);
    assert.equal(row.mtgjson_uuid, 'mtgjson-uuid');
    assert.equal(row.name, 'Blue Card');
    assert.equal(row.cmc, 2);
    assert.equal(row.colors, 'U');
    assert.equal(row.price_usd, 2.5);
    assert.equal(row.price_usd_foil, 4.75);
    assert.equal(row.oracle_text, 'Draw a card.');
    assert.equal(row.source_sync_id, 'mtgjson-sync');
    assert.ok(row.updated_at >= before);
    const raw = JSON.parse(row.mtgjson_data);
    assert.equal(raw.name, card.name);
    assert.equal(raw.prices.paper, '[nested object]');
    assert.match(UPSERT_FROM_MTGJSON_SQL, /mtgjson_data = excluded\.mtgjson_data/);
    for (const key of Object.keys(row)) assert.ok(UPSERT_FROM_MTGJSON_SQL.includes('@' + key), key);
});

test('Scryfall mapping joins face fields and calculates color masks', () => {
    const card = {
        id: ID,
        oracle_id: 'oracle-1',
        layout: 'transform',
        name: 'Front // Back',
        set: 'xyz',
        card_faces: [
            { mana_cost: '{U}', oracle_text: 'front rules', flavor_text: 'front quote', power: '2', toughness: '3', artist: 'Artist', illustration_id: 'art-1' },
            { oracle_text: 'back rules', flavor_text: 'back quote', power: '4', toughness: '4' },
        ],
        colors: ['U'],
        color_identity: ['U', 'B'],
        produced_mana: ['G'],
        color_indicator: ['R'],
        keywords: ['Flying'],
        prices: { usd: '1.25', usd_foil: '2.50', eur: '0.90' },
        legalities: { commander: 'legal' },
        foil: true,
        nonfoil: false,
    };
    const row = mapScryfallCardToRow(card, 'scryfall-sync');
    assert.equal(row.mana_cost, '{U}');
    assert.equal(row.oracle_text, ['front rules', '//', 'back rules'].join(String.fromCharCode(10)));
    assert.equal(row.flavor_text, ['front quote', '//', 'back quote'].join(String.fromCharCode(10)));
    assert.equal(row.illustration_id, 'art-1');
    assert.equal(row.artist, 'Artist');
    assert.equal(row.power, '2');
    assert.equal(row.power_num, 2);
    assert.equal(row.color_mask, 2);
    assert.equal(row.identity_mask, 6);
    assert.equal(row.produced_mana_mask, 16);
    assert.equal(row.color_indicator_mask, 8);
    assert.equal(row.price_usd, 1.25);
    assert.equal(row.price_usd_foil, 2.5);
    assert.equal(row.price_eur, 0.9);
    assert.equal(row.foil, 1);
    assert.equal(row.nonfoil, 0);
    assert.equal(row.source_sync_id, 'scryfall-sync');
    assert.equal(row.legalities, '{"commander":"legal"}');
    const raw = JSON.parse(row.scryfall_data);
    assert.equal(raw.name, card.name);
    assert.equal(raw.prices.usd, '1.25');
    assert.deepEqual(raw.card_faces, card.card_faces);
    assert.match(UPSERT_FROM_SCRYFALL_SQL, /scryfall_synced_at = excluded\.scryfall_synced_at/);
    for (const key of Object.keys(row)) assert.ok(UPSERT_FROM_SCRYFALL_SQL.includes('@' + key), key);
});

test('Scryfall top-level fields take precedence and invalid numeric values become null', () => {
    const row = mapScryfallCardToRow({
        id: ID,
        oracle_text: 'top-level rules',
        flavor_text: 'top-level flavor',
        mana_cost: '{G}',
        power: 'not numeric',
        toughness: null,
        colors: ['Z'],
        prices: { usd: '', eur: 'invalid' },
    }, 'test');
    assert.equal(row.oracle_text, 'top-level rules');
    assert.equal(row.flavor_text, 'top-level flavor');
    assert.equal(row.mana_cost, '{G}');
    assert.equal(row.power_num, null);
    assert.equal(row.toughness_num, null);
    assert.equal(row.colors, 'Z');
    assert.equal(row.color_mask, 0);
    assert.equal(row.price_usd, null);
    assert.ok(Number.isNaN(row.price_eur));
});

test('Scryfall mapping reuses bounded source JSON and safely serializes oversized lines', () => {
    const card = { id: ID, name: 'Stored Card' };
    const rawJson = JSON.stringify(card);
    assert.equal(mapScryfallCardToRow(card, 'test', rawJson).scryfall_data, rawJson);

    const oversized = { id: ID, description: 'x'.repeat(49 * 1024) };
    const oversizedJson = JSON.stringify(oversized);
    const stored = mapScryfallCardToRow(oversized, 'test', oversizedJson).scryfall_data;
    assert.notEqual(stored, oversizedJson);
    assert.match(JSON.parse(stored).description, /\.\.\.\[TRUNCATED\]$/);
});

test('metadata tags stay ordered, normalized, and deduplicated', () => {
    const tags = deriveMetadataTags({
        keywords: ['Flying', 'flying'],
        set_type: 'core',
        frame_effects: ['showcase', 'showcase'],
        promo_types: ['buy_a_box'],
        border_color: 'black',
        full_art: true,
        textless: true,
        reserved: true,
        oversized: true,
        digital: true,
        booster: false,
    });
    assert.deepEqual(tags, [
        'keyword:flying', 'settype:core', 'frame:showcase', 'promo:buy_a_box',
        'border:black', 'full_art', 'textless', 'reserved', 'oversized', 'digital', 'non_booster',
    ]);
});

test('metadata tag derivation degrades safely on malformed upstream objects', () => {
    const hostile = new Proxy({}, { get() { throw new Error('malformed card'); } });
    assert.deepEqual(deriveMetadataTags(hostile), []);
});
