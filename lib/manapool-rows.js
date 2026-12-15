'use strict';

const crypto = require('crypto');
const { safeStringifyParsedBounded } = require('./safe-json');
const MAX_RAW_ORDER_BYTES = 8 * 1024;

const CONDITION_LABELS = { DMG: 'Damaged', HP: 'Heavily Played', MP: 'Moderately Played', LP: 'Lightly Played', NM: 'Near Mint' };
const MANAPOOL_PRICE_FIELDS = [
    { field: 'price_cents_nm', condition: 'NM', foil: 0 },
    { field: 'price_cents_lp_plus', condition: 'LP+', foil: 0 },
    { field: 'price_cents', condition: 'PLD', foil: 0 },
    { field: 'price_cents_nm_foil', condition: 'NM', foil: 1 },
    { field: 'price_cents_lp_plus_foil', condition: 'LP+', foil: 1 },
    { field: 'price_cents_foil', condition: 'PLD', foil: 1 },
    { field: 'price_cents_nm_etched', condition: 'NM (etched)', foil: 1 },
    { field: 'price_cents_lp_plus_etched', condition: 'LP+ (etched)', foil: 1 },
    { field: 'price_cents_etched', condition: 'PLD (etched)', foil: 1 },
];

function dayStartTimestamp(sourceDateStr) {
    const t = Date.parse(`${sourceDateStr}T00:00:00.000Z`);
    return Number.isFinite(t) ? t : Date.now();
}

/** Stable hash used as the manapool_sales primary key. */
function saleId(parts) { return crypto.createHash('md5').update(parts.join('-')).digest('hex'); }

/**
 * Expands one ManaPool catalog entry (root shape: {"data":[<card>,...]},
 * confirmed via live inspection) into zero or more `manapool_sales` rows.
 * Preferred source is each variant's `recent_sales[]` — genuine historical
 * transactions with real timestamps. When a card has no recorded sales yet
 * (common for low-volume cards), falls back to the flat price_cents ladder
 * as a single dated snapshot so we still capture *something* for every
 * card, every day.
 */
function expandManapoolEntryToRows(scryfallId, entry, sourceDate) {
    const rows = [];
    if (!entry || typeof entry !== 'object') return rows;
    const dayTs = dayStartTimestamp(sourceDate);

    if (Array.isArray(entry.variants) && entry.variants.length > 0) {
        for (const variant of entry.variants) {
            try {
                if (!variant || typeof variant !== 'object') continue;
                if (!Array.isArray(variant.recent_sales) || variant.recent_sales.length === 0) continue;

                const condition = CONDITION_LABELS[variant.condition_id] || variant.condition_id || 'NM';
                const foil = (variant.finish_id === 'FO' || variant.finish_id === 'ET') ? 1 : 0;
                const language = variant.language_id || 'EN';

                // BUGFIX (found via live testing): two genuinely separate sales
                // can legitimately share identical (created_at, price, quantity)
                // — e.g. a single buyer's order producing several line items
                // batched at the same timestamp. Conflict resolution is on the
                // `id` primary key alone (see the manapool_sales schema note),
                // so an `occurrence` counter is folded into the hash to keep
                // such sales as distinct rows instead of one silently
                // swallowing the other as a "dupe". The counter is
                // deterministic for a re-parse of the exact same file (same
                // array order => same occurrence numbers), so re-ingesting the
                // same day's archive still dedupes correctly against itself.
                const occurrences = new Map();
                const hashPrefix = (scryfallId ?? '') + '-' + (variant.product_id || variant.tcgplayer_sku_id || '') + '-';
                for (const sale of variant.recent_sales) {
                    try {
                        if (!sale || typeof sale !== 'object') continue;
                        const cents = Number(sale.price);
                        if (!cents || cents <= 0) continue;
                        const saleDate = Date.parse(sale.created_at);
                        const quantity = Number(sale.quantity) > 0 ? Number(sale.quantity) : 1;
                        const dedupKey = `${sale.created_at}|${cents}|${quantity}`;
                        const occurrence = occurrences.get(dedupKey) || 0;
                        occurrences.set(dedupKey, occurrence + 1);

                        rows.push({
                            id: crypto.createHash('md5').update(hashPrefix + (sale.created_at ?? '') + '-' + cents + '-' + quantity + '-' + occurrence).digest('hex'),
                            scryfall_id: scryfallId,
                            date: Number.isFinite(saleDate) ? saleDate : dayTs,
                            price: cents / 100,
                            condition,
                            foil,
                            language,
                            quantity,
                            raw_data: safeStringifyParsedBounded({ variant_product_id: variant.product_id, condition_id: variant.condition_id, finish_id: variant.finish_id, language_id: language, sale }, MAX_RAW_ORDER_BYTES),
                            source_date: sourceDate,
                            ingested_at: Date.now(),
                        });
                    } catch (e) { /* one bad sale entry never aborts the rest */ }
                }
            } catch (e) { /* one bad variant never aborts the rest */ }
        }
        if (rows.length > 0) return rows;
    }

    try {
        const baseQty = Number(entry.available_quantity) > 0 ? Number(entry.available_quantity) : 1;
        for (const { field, condition, foil } of MANAPOOL_PRICE_FIELDS) {
            const cents = entry[field];
            if (typeof cents !== 'number' || cents <= 0) continue;
            rows.push({
                id: saleId([scryfallId, sourceDate, field]),
                scryfall_id: scryfallId,
                date: dayTs,
                price: cents / 100,
                condition,
                foil,
                language: 'EN',
                quantity: baseQty,
                raw_data: safeStringifyParsedBounded(entry, MAX_RAW_ORDER_BYTES),
                source_date: sourceDate,
                ingested_at: Date.now(),
            });
        }
    } catch (e) { /* non-fatal */ }
    return rows;
}

module.exports = { expandManapoolEntryToRows };
