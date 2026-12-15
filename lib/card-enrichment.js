'use strict';

const { UPSERT_FROM_SCRYFALL_SQL, mapScryfallCardToRow, deriveMetadataTags } = require('./card-mapping');

function createCardEnricher({ fetchCard, getDb, withWriteLock, upsertCardTags, onEnriched, updateCounts, log }) {
    return async function enrichCardById(scryfallId) {
        try {
            const card = await fetchCard(scryfallId);
            if (!card) {
                // Genuinely absent cards get a sentinel so the trickle worker will not retry forever.
                await withWriteLock(async () => {
                    try { getDb().prepare('UPDATE cards SET scryfall_synced_at = ? WHERE scryfall_id = ?').run(-1, scryfallId); }
                    catch (error) { log('ENRICH_ERR', `Failed to mark ${scryfallId} as checked-absent: ${error.message}`); }
                });
                return false;
            }

            const row = mapScryfallCardToRow(card, 'enrichment');
            const tags = deriveMetadataTags(card);
            await withWriteLock(async () => {
                getDb().prepare(UPSERT_FROM_SCRYFALL_SQL).run(row);
                if (tags.length > 0) upsertCardTags(row.scryfall_id, tags, 'metadata');
            });
            onEnriched();
            updateCounts();
            return true;
        } catch (error) {
            log('ENRICH_ERR', `Failed to enrich ${scryfallId}: ${error.message}`);
            return false;
        }
    };
}

module.exports = { createCardEnricher };
