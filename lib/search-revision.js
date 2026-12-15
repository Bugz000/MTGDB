'use strict';

const { CARD_TABLE_COLUMNS } = require('./schema');

// Search depends on card fields and tag tables. Image and sales writes do not
// change search counts, so keep their commits out of count-cache invalidation.
// Count predicates and uniqueness do not depend on prices. Pages are still read fresh.
const NON_SEARCH_COLUMNS = new Set(['mtgjson_data', 'scryfall_data', 'updated_at', 'source_sync_id',
    'scryfall_synced_at', 'price_usd', 'price_usd_foil', 'price_eur']);
const SEARCH_COLUMNS = Object.keys(CARD_TABLE_COLUMNS).filter(column => !NON_SEARCH_COLUMNS.has(column));
const TAG_TABLES = ['card_tags', 'oracle_tags', 'illustration_tags'];

function ensureSearchRevision(db) {
    db.transaction(() => {
        db.exec('CREATE TABLE IF NOT EXISTS search_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);' +
            'INSERT OR IGNORE INTO search_revision VALUES (1, 0);');
        const bump = 'UPDATE search_revision SET revision = revision + 1 WHERE id = 1;';
        const changed = SEARCH_COLUMNS.map(column => 'old.' + column + ' IS NOT new.' + column).join(' OR ');
        db.exec('CREATE TRIGGER IF NOT EXISTS search_cards_insert AFTER INSERT ON cards BEGIN ' + bump + ' END;' +
            'CREATE TRIGGER IF NOT EXISTS search_cards_delete AFTER DELETE ON cards BEGIN ' + bump + ' END;' +
            'CREATE TRIGGER IF NOT EXISTS search_cards_update AFTER UPDATE OF ' + SEARCH_COLUMNS.join(', ') + ' ON cards WHEN ' + changed + ' BEGIN ' + bump + ' END;');
        for (const table of TAG_TABLES) {
            for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
                db.exec('CREATE TRIGGER IF NOT EXISTS search_' + table + '_' + event.toLowerCase() +
                    ' AFTER ' + event + ' ON ' + table + ' BEGIN ' + bump + ' END;');
            }
        }
    }).immediate();
}

module.exports = { ensureSearchRevision };
