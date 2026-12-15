'use strict';

const { COLOR_BITS } = require('./color-bits');
const { safeStringifyBounded } = require('./safe-json');
const MAX_RAW_CARD_BYTES = 48 * 1024;

function colorsToMask(colorArr) {
    if (!Array.isArray(colorArr)) return 0;
    let mask = 0;
    for (const c of colorArr) { if (COLOR_BITS[c]) mask |= COLOR_BITS[c]; }
    return mask;
}

function parseNumOrNull(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
}

/** Most recent value from an MTGJSON {date: price} block. */
function extractLatestPrice(priceBlock) {
    if (!priceBlock) return 0;
    const dates = Object.keys(priceBlock).sort();
    if (dates.length === 0) return 0;
    return priceBlock[dates[dates.length - 1]] || 0;
}

/** Comma-joined string from an array field, or null. Scryfall stores a
 *  dozen fields this way and every one repeated the same ternary. */
function joinOrNull(value) { return Array.isArray(value) ? value.join(',') : null; }

/**
 * Maps one MTGJSON card record into a row for the shared `cards` table.
 * Only columns MTGJSON can plausibly know about are included in the
 * returned object; the corresponding UPSERT statement (see
 * UPSERT_FROM_MTGJSON_SQL) only touches those columns, using
 * COALESCE(excluded.col, cards.col) so a value already contributed by
 * Scryfall/another source is never clobbered with a null just because this
 * source doesn't know that field.
 */
function mapMtgjsonCardToRow(card, syncId) {
    let priceUsd = 0;
    let priceUsdFoil = 0;
    try {
        const paper = card.prices && card.prices.paper;
        if (paper) {
            if (paper.tcgplayer) {
                priceUsd = extractLatestPrice(paper.tcgplayer.retail && paper.tcgplayer.retail.normal);
                priceUsdFoil = extractLatestPrice(paper.tcgplayer.retail && paper.tcgplayer.retail.foil);
            }
            if (!priceUsd && paper.cardkingdom) {
                priceUsd = extractLatestPrice(paper.cardkingdom.retail && paper.cardkingdom.retail.normal);
            }
        }
    } catch (e) { /* price block malformed — not fatal, just skip pricing for this card */ }

    return {
        scryfall_id: card.identifiers.scryfallId,
        mtgjson_uuid: card.uuid || null,
        name: card.name || null,
        set_code: card.setCode || null,
        set_name: card.setName || null,
        collector_number: card.number || null,
        rarity: card.rarity || null,
        type_line: card.type || null,
        mana_cost: card.manaCost || null,
        cmc: typeof card.manaValue === 'number' ? card.manaValue : (typeof card.convertedManaCost === 'number' ? card.convertedManaCost : null),
        colors: joinOrNull(card.colors),
        layout: card.layout || null,
        artist: card.artist || null,
        oracle_text: card.text || null,
        price_usd: priceUsd || null,
        price_usd_foil: priceUsdFoil || null,
        mtgjson_data: safeStringifyBounded(card, MAX_RAW_CARD_BYTES),
        updated_at: Date.now(),
        source_sync_id: syncId,
    };
}

const MTGJSON_COLUMNS = [
    'scryfall_id', 'mtgjson_uuid', 'name', 'set_code', 'set_name', 'collector_number',
    'rarity', 'type_line', 'mana_cost', 'cmc', 'colors', 'layout', 'artist', 'oracle_text',
    'price_usd', 'price_usd_foil', 'mtgjson_data', 'updated_at', 'source_sync_id',
];
const MTGJSON_REPLACED = new Set(['mtgjson_data', 'updated_at', 'source_sync_id']);
const MTGJSON_GUARDED = ['name', 'rarity', 'cmc'];

// SQLite updates an index when its column appears in SET, even if its value
// stays the same. The guarded form omits those columns only when equal.
function mtgjsonUpsertSql(guarded = false) {
    const updates = MTGJSON_COLUMNS.slice(1).filter(col => !guarded || !MTGJSON_GUARDED.includes(col));
    const assignments = updates.map(col => col + ' = ' + (MTGJSON_REPLACED.has(col)
        ? 'excluded.' + col : 'COALESCE(excluded.' + col + ', cards.' + col + ')'));
    const condition = guarded ? ' WHERE ' + MTGJSON_GUARDED.map(col =>
        'cards.' + col + ' IS COALESCE(excluded.' + col + ', cards.' + col + ')').join(' AND ') : '';
    return 'INSERT INTO cards (' + MTGJSON_COLUMNS.join(', ') + ') VALUES (' +
        MTGJSON_COLUMNS.map(col => '@' + col).join(', ') + ') ON CONFLICT(scryfall_id) DO UPDATE SET ' +
        assignments.join(', ') + condition;
}
const UPSERT_FROM_MTGJSON_SQL = mtgjsonUpsertSql();
const GUARDED_UPSERT_FROM_MTGJSON_SQL = mtgjsonUpsertSql(true);

/**
 * Maps one raw Scryfall card object (from bulk data OR the single-card API
 * — same shape) into a row covering the FULL comprehensive column set.
 * Scryfall is treated as the most complete single source, so its UPSERT
 * touches nearly every column; COALESCE still protects against a
 * partially-null record (e.g. a transform card missing top-level
 * oracle_text) from wiping out a good value contributed earlier.
 */
function mapScryfallCardToRow(card, syncId, rawJson = null) {
    const faces = Array.isArray(card.card_faces) ? card.card_faces : null;
    const face0 = faces && faces.length > 0 ? faces[0] : null;
    // Top-level value wins; otherwise fall back to face data. Multi-face text
    // fields are joined so a DFC's full text is searchable from one row.
    const joinFaces = (key) => (faces ? faces.map((f) => f[key] || '').filter(Boolean).join('\n//\n') : null);
    const fromFace = (key) => (card[key] != null ? card[key] : (face0 ? face0[key] : null));

    const oracleText = card.oracle_text != null ? card.oracle_text : joinFaces('oracle_text');
    const flavorText = card.flavor_text != null ? card.flavor_text : joinFaces('flavor_text');
    const power = fromFace('power');
    const toughness = fromFace('toughness');
    const loyalty = fromFace('loyalty');
    // Art tags (Section 12) join against illustration_id — Scryfall puts this
    // at the top level for single-faced cards, or per-face for DFCs (each face
    // can have its own separate illustration).
    const illustrationId = card.illustration_id || (face0 ? face0.illustration_id : null) || null;
    const prices = card.prices || {};

    return {
        scryfall_id: card.id,
        oracle_id: card.oracle_id || null,
        illustration_id: illustrationId,
        name: card.name || null,
        lang: card.lang || null,
        set_code: card.set || null,
        set_name: card.set_name || null,
        set_type: card.set_type || null,
        collector_number: card.collector_number || null,
        rarity: card.rarity || null,
        type_line: card.type_line || null,
        mana_cost: fromFace('mana_cost') || null,
        cmc: typeof card.cmc === 'number' ? card.cmc : null,
        colors: joinOrNull(card.colors),
        color_identity: joinOrNull(card.color_identity),
        color_mask: colorsToMask(card.colors),
        identity_mask: colorsToMask(card.color_identity),
        produced_mana: joinOrNull(card.produced_mana),
        produced_mana_mask: Array.isArray(card.produced_mana) ? colorsToMask(card.produced_mana) : null,
        color_indicator: joinOrNull(card.color_indicator),
        color_indicator_mask: Array.isArray(card.color_indicator) ? colorsToMask(card.color_indicator) : null,
        keywords: joinOrNull(card.keywords),
        power: power != null ? String(power) : null,
        power_num: parseNumOrNull(power),
        toughness: toughness != null ? String(toughness) : null,
        toughness_num: parseNumOrNull(toughness),
        loyalty: loyalty != null ? String(loyalty) : null,
        loyalty_num: parseNumOrNull(loyalty),
        layout: card.layout || null,
        artist: card.artist || (face0 ? face0.artist : null) || null,
        oracle_text: oracleText || null,
        flavor_text: flavorText || null,
        legalities: card.legalities ? safeStringifyBounded(card.legalities, 4096) : null,
        games: joinOrNull(card.games),
        reserved: card.reserved ? 1 : 0,
        foil: card.foil ? 1 : 0,
        nonfoil: card.nonfoil ? 1 : 0,
        full_art: card.full_art ? 1 : 0,
        textless: card.textless ? 1 : 0,
        promo: card.promo ? 1 : 0,
        variation: card.variation ? 1 : 0,
        border_color: card.border_color || null,
        frame: card.frame || null,
        released_at: card.released_at || null,
        edhrec_rank: typeof card.edhrec_rank === 'number' ? card.edhrec_rank : null,
        penny_rank: typeof card.penny_rank === 'number' ? card.penny_rank : null,
        watermark: card.watermark || null,
        price_usd: prices.usd ? parseFloat(prices.usd) : null,
        price_usd_foil: prices.usd_foil ? parseFloat(prices.usd_foil) : null,
        price_eur: prices.eur ? parseFloat(prices.eur) : null,
        scryfall_data: typeof rawJson === 'string' && Buffer.byteLength(rawJson) <= MAX_RAW_CARD_BYTES
            ? rawJson
            : safeStringifyBounded(card, MAX_RAW_CARD_BYTES),
        updated_at: Date.now(),
        source_sync_id: syncId,
        scryfall_synced_at: Date.now(),
    };
}

const UPSERT_FROM_SCRYFALL_SQL = `
    INSERT INTO cards (scryfall_id, oracle_id, illustration_id, name, lang, set_code, set_name, set_type, collector_number,
        rarity, type_line, mana_cost, cmc, colors, color_identity, color_mask, identity_mask,
        produced_mana, produced_mana_mask, color_indicator, color_indicator_mask, keywords,
        power, power_num, toughness, toughness_num, loyalty, loyalty_num, layout, artist, oracle_text,
        flavor_text, legalities, games, reserved, foil, nonfoil, full_art, textless, promo, variation,
        border_color, frame, released_at, edhrec_rank, penny_rank, watermark, price_usd, price_usd_foil,
        price_eur, scryfall_data, updated_at, source_sync_id, scryfall_synced_at)
    VALUES (@scryfall_id, @oracle_id, @illustration_id, @name, @lang, @set_code, @set_name, @set_type, @collector_number,
        @rarity, @type_line, @mana_cost, @cmc, @colors, @color_identity, @color_mask, @identity_mask,
        @produced_mana, @produced_mana_mask, @color_indicator, @color_indicator_mask, @keywords,
        @power, @power_num, @toughness, @toughness_num, @loyalty, @loyalty_num, @layout, @artist, @oracle_text,
        @flavor_text, @legalities, @games, @reserved, @foil, @nonfoil, @full_art, @textless, @promo, @variation,
        @border_color, @frame, @released_at, @edhrec_rank, @penny_rank, @watermark, @price_usd, @price_usd_foil,
        @price_eur, @scryfall_data, @updated_at, @source_sync_id, @scryfall_synced_at)
    ON CONFLICT(scryfall_id) DO UPDATE SET
        oracle_id = COALESCE(excluded.oracle_id, cards.oracle_id),
        illustration_id = COALESCE(excluded.illustration_id, cards.illustration_id),
        name = COALESCE(excluded.name, cards.name),
        lang = COALESCE(excluded.lang, cards.lang),
        set_code = COALESCE(excluded.set_code, cards.set_code),
        set_name = COALESCE(excluded.set_name, cards.set_name),
        set_type = COALESCE(excluded.set_type, cards.set_type),
        collector_number = COALESCE(excluded.collector_number, cards.collector_number),
        rarity = COALESCE(excluded.rarity, cards.rarity),
        type_line = COALESCE(excluded.type_line, cards.type_line),
        mana_cost = COALESCE(excluded.mana_cost, cards.mana_cost),
        cmc = COALESCE(excluded.cmc, cards.cmc),
        colors = COALESCE(excluded.colors, cards.colors),
        color_identity = COALESCE(excluded.color_identity, cards.color_identity),
        color_mask = COALESCE(excluded.color_mask, cards.color_mask),
        identity_mask = COALESCE(excluded.identity_mask, cards.identity_mask),
        produced_mana = COALESCE(excluded.produced_mana, cards.produced_mana),
        produced_mana_mask = COALESCE(excluded.produced_mana_mask, cards.produced_mana_mask),
        color_indicator = COALESCE(excluded.color_indicator, cards.color_indicator),
        color_indicator_mask = COALESCE(excluded.color_indicator_mask, cards.color_indicator_mask),
        keywords = COALESCE(excluded.keywords, cards.keywords),
        power = COALESCE(excluded.power, cards.power),
        power_num = COALESCE(excluded.power_num, cards.power_num),
        toughness = COALESCE(excluded.toughness, cards.toughness),
        toughness_num = COALESCE(excluded.toughness_num, cards.toughness_num),
        loyalty = COALESCE(excluded.loyalty, cards.loyalty),
        loyalty_num = COALESCE(excluded.loyalty_num, cards.loyalty_num),
        layout = COALESCE(excluded.layout, cards.layout),
        artist = COALESCE(excluded.artist, cards.artist),
        oracle_text = COALESCE(excluded.oracle_text, cards.oracle_text),
        flavor_text = COALESCE(excluded.flavor_text, cards.flavor_text),
        legalities = COALESCE(excluded.legalities, cards.legalities),
        games = COALESCE(excluded.games, cards.games),
        reserved = COALESCE(excluded.reserved, cards.reserved),
        foil = COALESCE(excluded.foil, cards.foil),
        nonfoil = COALESCE(excluded.nonfoil, cards.nonfoil),
        full_art = COALESCE(excluded.full_art, cards.full_art),
        textless = COALESCE(excluded.textless, cards.textless),
        promo = COALESCE(excluded.promo, cards.promo),
        variation = COALESCE(excluded.variation, cards.variation),
        border_color = COALESCE(excluded.border_color, cards.border_color),
        frame = COALESCE(excluded.frame, cards.frame),
        released_at = COALESCE(excluded.released_at, cards.released_at),
        edhrec_rank = COALESCE(excluded.edhrec_rank, cards.edhrec_rank),
        penny_rank = COALESCE(excluded.penny_rank, cards.penny_rank),
        watermark = COALESCE(excluded.watermark, cards.watermark),
        price_usd = COALESCE(excluded.price_usd, cards.price_usd),
        price_usd_foil = COALESCE(excluded.price_usd_foil, cards.price_usd_foil),
        price_eur = COALESCE(excluded.price_eur, cards.price_eur),
        scryfall_data = excluded.scryfall_data,
        updated_at = excluded.updated_at,
        source_sync_id = excluded.source_sync_id,
        scryfall_synced_at = excluded.scryfall_synced_at
`;

// Positional bindings avoid repeated named-parameter lookups during bulk imports.
const SCRYFALL_BIND_COLUMNS = [...UPSERT_FROM_SCRYFALL_SQL.matchAll(/@(\w+)/g)].map(match => match[1]);
const SCRYFALL_POSITIONAL_SQL = UPSERT_FROM_SCRYFALL_SQL.replace(/@\w+/g, '?');
function bindScryfallRow(row) { return SCRYFALL_BIND_COLUMNS.map(column => row[column]); }

// Array fields that expand into prefixed tags, and boolean flags that become
// bare ones. Declared as data so adding a tag is a one-line change.
// `lower` is per-field on purpose and is NOT an oversight to tidy up:
// keywords are normalised to lowercase, frame_effects/promo_types are stored
// exactly as Scryfall publishes them. Insertion order below is also
// deliberate — it is the order tags come back out of the API.
const TAG_ARRAY_FIELDS = [
    { field: 'keywords', prefix: 'keyword', lower: true },
    { field: 'frame_effects', prefix: 'frame', lower: false },
    { field: 'promo_types', prefix: 'promo', lower: false },
];
const TAG_FLAG_FIELDS = ['full_art', 'textless', 'reserved', 'oversized', 'digital'];

function deriveMetadataTags(card) {
    const tags = new Set();
    try {
        const addArray = ({ field, prefix, lower }) => {
            if (!Array.isArray(card[field])) return;
            for (const value of card[field]) tags.add(`${prefix}:${lower ? String(value).toLowerCase() : value}`);
        };
        addArray(TAG_ARRAY_FIELDS[0]);                          // keywords
        if (card.set_type) tags.add(`settype:${card.set_type}`);
        addArray(TAG_ARRAY_FIELDS[1]);                          // frame_effects
        addArray(TAG_ARRAY_FIELDS[2]);                          // promo_types
        if (card.border_color) tags.add(`border:${card.border_color}`);
        for (const field of TAG_FLAG_FIELDS) if (card[field]) tags.add(field);
        if (card.booster === false) tags.add('non_booster');
    } catch (e) { /* tag derivation is a nice-to-have; never fail the ingest over it */ }
    return [...tags];
}

module.exports = {
    UPSERT_FROM_MTGJSON_SQL,
    GUARDED_UPSERT_FROM_MTGJSON_SQL,
    UPSERT_FROM_SCRYFALL_SQL,
    SCRYFALL_BIND_COLUMNS, SCRYFALL_POSITIONAL_SQL, bindScryfallRow,
    mapMtgjsonCardToRow,
    mapScryfallCardToRow,
    deriveMetadataTags,
};
