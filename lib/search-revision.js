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
        db.exec('CREATE TABLE IF NOT EXISTS search_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, card_count INTEGER NOT NULL);');
        const columns = db.prepare('PRAGMA table_info(search_revision)').all();
        if (!columns.some(column => column.name === 'card_count')) {
            db.exec('ALTER TABLE search_revision ADD COLUMN card_count INTEGER NOT NULL DEFAULT 0;');
            db.exec('UPDATE search_revision SET card_count = (SELECT count(*) FROM cards) WHERE id = 1;' +
                'DROP TRIGGER IF EXISTS search_cards_insert; DROP TRIGGER IF EXISTS search_cards_delete;');
        }
        if (!db.prepare('SELECT 1 FROM search_revision WHERE id = 1').get()) {
            db.exec('INSERT INTO search_revision SELECT 1, 0, count(*) FROM cards;');
        }
        const bump = 'UPDATE search_revision SET revision = revision + 1 WHERE id = 1;';
        const changed = SEARCH_COLUMNS.map(column => 'old.' + column + ' IS NOT new.' + column).join(' OR ');
        db.exec('CREATE TRIGGER IF NOT EXISTS search_cards_insert AFTER INSERT ON cards BEGIN ' +
            'UPDATE search_revision SET revision = revision + 1, card_count = card_count + 1 WHERE id = 1; END;' +
            'CREATE TRIGGER IF NOT EXISTS search_cards_delete AFTER DELETE ON cards BEGIN ' +
            'UPDATE search_revision SET revision = revision + 1, card_count = card_count - 1 WHERE id = 1; END;' +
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
