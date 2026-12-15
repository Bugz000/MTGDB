'use strict';

const { ManaCost } = require('./mana-cost');

const CARD_TABLE_COLUMNS = {
    scryfall_id: 'TEXT PRIMARY KEY',
    mtgjson_uuid: 'TEXT',
    oracle_id: 'TEXT',
    illustration_id: 'TEXT',
    name: 'TEXT',
    lang: 'TEXT',
    set_code: 'TEXT',
    set_name: 'TEXT',
    set_type: 'TEXT',
    collector_number: 'TEXT',
    rarity: 'TEXT',
    type_line: 'TEXT',
    mana_cost: 'TEXT',
    cmc: 'REAL',
    colors: 'TEXT',
    color_identity: 'TEXT',
    color_mask: 'INTEGER',
    identity_mask: 'INTEGER',
    produced_mana: 'TEXT',
    produced_mana_mask: 'INTEGER',
    color_indicator: 'TEXT',
    color_indicator_mask: 'INTEGER',
    keywords: 'TEXT',
    power: 'TEXT',
    power_num: 'REAL',
    toughness: 'TEXT',
    toughness_num: 'REAL',
    loyalty: 'TEXT',
    loyalty_num: 'REAL',
    layout: 'TEXT',
    artist: 'TEXT',
    oracle_text: 'TEXT',
    flavor_text: 'TEXT',
    legalities: 'TEXT',
    games: 'TEXT',
    reserved: 'INTEGER',
    foil: 'INTEGER',
    nonfoil: 'INTEGER',
    full_art: 'INTEGER',
    textless: 'INTEGER',
    promo: 'INTEGER',
    variation: 'INTEGER',
    border_color: 'TEXT',
    frame: 'TEXT',
    released_at: 'TEXT',
    edhrec_rank: 'INTEGER',
    penny_rank: 'INTEGER',
    watermark: 'TEXT',
    price_usd: 'REAL',
    price_usd_foil: 'REAL',
    price_eur: 'REAL',
    mtgjson_data: 'TEXT',
    scryfall_data: 'TEXT',
    updated_at: 'INTEGER',
    source_sync_id: 'TEXT',
    scryfall_synced_at: 'INTEGER',
};

function buildCreateCardsTableSQL() {
    const cols = Object.entries(CARD_TABLE_COLUMNS).map(([name, type]) => `${name} ${type}`).join(',\n                ');
    return `CREATE TABLE IF NOT EXISTS cards (\n                ${cols}\n            );`;
}

function registerManaMatchFunction(dbHandle, log = () => {}) {
    try {
        dbHandle.function('MANA_MATCH', { deterministic: true }, (cardCost, queryVal, op) => ManaCost.matches(cardCost, queryVal, op));
    } catch (error) {
        log('DB_ERR', 'Failed to register MANA_MATCH SQL function: ' + error.message);
    }
}



// Every table's full column set, so ANY older database — including one
// predating a table entirely — is brought fully up to date on boot rather
// than only the four tables that happened to have had a migration written
// for them. SCHEMA_SQL creates whatever is missing wholesale (CREATE TABLE
// IF NOT EXISTS); this map then fills in per-column gaps in tables that
// already exist but are a version behind. `cards` reuses CARD_TABLE_COLUMNS
// so the schema and the migration can never disagree about it.
const MIGRATION_COLUMNS = {
    cards: CARD_TABLE_COLUMNS,
    card_tags: { scryfall_id: 'TEXT', tag: 'TEXT', source: "TEXT DEFAULT 'metadata'" },
    oracle_tags: { tag_id: 'TEXT', slug: 'TEXT', label: 'TEXT', oracle_id: 'TEXT' },
    illustration_tags: { tag_id: 'TEXT', slug: 'TEXT', label: 'TEXT', illustration_id: 'TEXT' },
    rulings: { id: 'TEXT', oracle_id: 'TEXT', scryfall_id: 'TEXT', published_at: 'TEXT', source: 'TEXT', comment: 'TEXT' },
    manapool_sales: {
        id: 'TEXT', scryfall_id: 'TEXT', date: 'INTEGER', price: 'REAL', condition: 'TEXT',
        foil: 'INTEGER', language: 'TEXT', quantity: 'INTEGER', raw_data: 'TEXT',
        source_date: 'TEXT', ingested_at: 'INTEGER',
    },
    image_cache: {
        scryfall_id: 'TEXT', type: 'TEXT', face: "TEXT NOT NULL DEFAULT 'front'", rel_path: 'TEXT',
        bytes: 'INTEGER', sha256: 'TEXT', cached_at: 'INTEGER',
        hit_count: 'INTEGER NOT NULL DEFAULT 0', last_hit_at: 'INTEGER',
    },
    sync_state: { key: 'TEXT', value: 'TEXT', updated_at: 'INTEGER' },
    import_audit: {
        date: 'TEXT', source: 'TEXT', file_entry_count: 'INTEGER', imported_count: 'INTEGER',
        skipped_count: 'INTEGER', expected_row_total: 'INTEGER', status: 'TEXT', checked_at: 'INTEGER',
    },
    audit_log: { ts: 'INTEGER', level: 'TEXT', tag: 'TEXT', message: 'TEXT' },
};

const SALES_LOOKUP_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date)';
const SALES_SCRYFALL_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_sales_scryfall ON manapool_sales(scryfall_id)';

const CARD_SET_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_cards_set ON cards(set_code COLLATE NOCASE)';

const UNIQUE_CARD_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_cards_unique_oracle ON cards(COALESCE(oracle_id, scryfall_id), released_at DESC, scryfall_id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_cards_unique_art ON cards(COALESCE(illustration_id, scryfall_id), released_at DESC, scryfall_id DESC)",
];

const CARD_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name COLLATE NOCASE)",
    CARD_SET_INDEX_SQL,
    "CREATE INDEX IF NOT EXISTS idx_cards_uuid ON cards(mtgjson_uuid)",
    "CREATE INDEX IF NOT EXISTS idx_cards_oracle_id ON cards(oracle_id)",
    "CREATE INDEX IF NOT EXISTS idx_cards_illustration_id ON cards(illustration_id) WHERE illustration_id IS NOT NULL",
    ...UNIQUE_CARD_INDEX_SQL,
    "CREATE INDEX IF NOT EXISTS idx_cards_rarity ON cards(rarity)",
    "CREATE INDEX IF NOT EXISTS idx_cards_cmc ON cards(cmc)",
    "CREATE INDEX IF NOT EXISTS idx_cards_released ON cards(released_at)",
    "CREATE INDEX IF NOT EXISTS idx_cards_missing_scry ON cards(scryfall_synced_at)"
];

const CARD_TAG_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_card_tags_tag ON card_tags(tag)';

const SCHEMA_SQL = `
    ${buildCreateCardsTableSQL()}
    ${CARD_INDEX_SQL.join(";\n    ")};

    CREATE TABLE IF NOT EXISTS card_tags (
        scryfall_id     TEXT,
        tag             TEXT,
        source          TEXT DEFAULT 'metadata',
        PRIMARY KEY (scryfall_id, tag)
    );
    ${CARD_TAG_INDEX_SQL};

    -- REAL Scryfall Tagger data (confirmed available as official bulk-data
    -- types 'oracle_tags' and 'art_tags' — see Section 12). Kept as their own
    -- tables joined by oracle_id/illustration_id at query time instead of
    -- exploding into card_tags per-printing, since one oracle tag can apply to
    -- thousands of printings and denormalizing would multiply the bulk file's
    -- row count by the average printings-per-card for no real benefit.
    CREATE TABLE IF NOT EXISTS oracle_tags (
        tag_id          TEXT,
        slug            TEXT,
        label           TEXT,
        oracle_id       TEXT,
        PRIMARY KEY (tag_id, oracle_id)
    );
    CREATE INDEX IF NOT EXISTS idx_oracle_tags_oracle ON oracle_tags(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_oracle_tags_slug ON oracle_tags(slug);

    CREATE TABLE IF NOT EXISTS illustration_tags (
        tag_id          TEXT,
        slug            TEXT,
        label           TEXT,
        illustration_id TEXT,
        PRIMARY KEY (tag_id, illustration_id)
    );
    CREATE INDEX IF NOT EXISTS idx_illustration_tags_illus ON illustration_tags(illustration_id);
    CREATE INDEX IF NOT EXISTS idx_illustration_tags_slug ON illustration_tags(slug);

    CREATE TABLE IF NOT EXISTS rulings (
        id              TEXT PRIMARY KEY,
        oracle_id       TEXT,
        scryfall_id     TEXT,
        published_at    TEXT,
        source          TEXT,
        comment         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rulings_oracle ON rulings(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_rulings_scryfall ON rulings(scryfall_id);

    CREATE TABLE IF NOT EXISTS manapool_sales (
        id              TEXT PRIMARY KEY,
        scryfall_id     TEXT,
        date            INTEGER,
        price           REAL,
        condition       TEXT,
        foil            INTEGER,
        language        TEXT,
        quantity        INTEGER,
        raw_data        TEXT,
        source_date     TEXT,
        ingested_at     INTEGER
    );
    ${SALES_SCRYFALL_INDEX_SQL};
    ${SALES_LOOKUP_INDEX_SQL};

    CREATE TABLE IF NOT EXISTS manapool_ledger_outbox (
        id TEXT PRIMARY KEY,
        rows_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS image_cache (
        scryfall_id     TEXT NOT NULL,
        type            TEXT NOT NULL,
        face            TEXT NOT NULL DEFAULT 'front',
        rel_path        TEXT,
        bytes           INTEGER,
        sha256          TEXT,
        cached_at       INTEGER,
        hit_count       INTEGER NOT NULL DEFAULT 0,
        last_hit_at     INTEGER,
        PRIMARY KEY (scryfall_id, type, face)
    );

    CREATE TABLE IF NOT EXISTS sync_state (
        key             TEXT PRIMARY KEY,
        value           TEXT,
        updated_at      INTEGER
    );

    CREATE TABLE IF NOT EXISTS import_audit (
        date            TEXT NOT NULL,
        source          TEXT NOT NULL,
        file_entry_count INTEGER,
        imported_count  INTEGER,
        skipped_count   INTEGER,
        expected_row_total INTEGER,
        status          TEXT,
        checked_at      INTEGER,
        PRIMARY KEY (date, source)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        ts              INTEGER,
        level           TEXT,
        tag             TEXT,
        message         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
`;

// FTS5 full-text index over the fields Scryfall search treats as "text"
// targets. External-content table keyed off cards' implicit rowid, kept in
// sync via triggers so every INSERT/UPDATE/UPSERT/DELETE on `cards`
// automatically maintains the index when indexed values change — nothing in the ingestion pipelines
// needs to know FTS5 exists.
const FTS_TRIGGERS_SQL = `
    CREATE TRIGGER IF NOT EXISTS cards_fts_ai AFTER INSERT ON cards BEGIN
        INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
        VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text);
    END;
    CREATE TRIGGER IF NOT EXISTS cards_fts_ad AFTER DELETE ON cards BEGIN
        INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text)
        VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text);
    END;
    CREATE TRIGGER IF NOT EXISTS cards_fts_au AFTER UPDATE ON cards
    WHEN old.rowid IS NOT new.rowid OR old.name IS NOT new.name OR
         old.type_line IS NOT new.type_line OR old.oracle_text IS NOT new.oracle_text OR
         old.flavor_text IS NOT new.flavor_text
    BEGIN
        INSERT INTO cards_fts(cards_fts, rowid, name, type_line, oracle_text, flavor_text)
        VALUES ('delete', old.rowid, old.name, old.type_line, old.oracle_text, old.flavor_text);
        INSERT INTO cards_fts(rowid, name, type_line, oracle_text, flavor_text)
        VALUES (new.rowid, new.name, new.type_line, new.oracle_text, new.flavor_text);
    END;
`;

const DB_PRAGMAS = [
    'journal_mode = WAL',
    'synchronous = NORMAL',
    'busy_timeout = 15000',
    'cache_size = -262144',
    'temp_store = MEMORY',
    'foreign_keys = OFF',
];

/** PRAGMA integrity_check(1) on any open handle. */
module.exports = { UNIQUE_CARD_INDEX_SQL, CARD_SET_INDEX_SQL, CARD_INDEX_SQL, CARD_TAG_INDEX_SQL, CARD_TABLE_COLUMNS, buildCreateCardsTableSQL, MIGRATION_COLUMNS, SCHEMA_SQL, FTS_TRIGGERS_SQL, DB_PRAGMAS, SALES_LOOKUP_INDEX_SQL, SALES_SCRYFALL_INDEX_SQL, registerManaMatchFunction };
