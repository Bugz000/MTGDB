'use strict';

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

function registerManaMatchFunction(dbHandle) {
    try {
        dbHandle.function('MANA_MATCH', { deterministic: true }, (cardCost, queryVal, op) => ManaCost.matches(cardCost, queryVal, op));
    } catch (e) {
        vLog('DB_ERR', `Failed to register MANA_MATCH SQL function: ${e.message}`);
    }
}

/** Removes SQLite's WAL/SHM sidecars for the main DB file. */
function removeDbSidecars() {
    for (const suffix of ['-wal', '-shm']) {
        const p = DB_PATH + suffix;
        if (fsSync.existsSync(p)) { try { fsSync.unlinkSync(p); } catch (e) { /* noop */ } }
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

/**
 * Forward-only column migration: adds any column a prior schema version is
 * missing, never drops anything. Four hand-written copies of this loop
 * collapsed into one function driven by MIGRATION_COLUMNS. No-op once
 * caught up, and safe on a table that doesn't exist yet.
 *
 * SQLite cannot ALTER a column into a PRIMARY KEY or add a UNIQUE column,
 * so a PK that genuinely changed shape needs a table rebuild — see
 * runStructuralMigrations(). Anything a plain ADD COLUMN can express is
 * handled here. `INTEGER PRIMARY KEY AUTOINCREMENT` columns are skipped
 * because they only exist at CREATE time (audit_log.id is why).
 */
function ensureColumns(table, columns) {
    let existing;
    try { existing = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name); }
    catch (e) { return 0; }
    if (existing.length === 0) return 0;

    let added = 0;
    for (const [col, type] of Object.entries(columns)) {
        if (existing.includes(col)) continue;
        // ADD COLUMN can't express a PRIMARY KEY; strip it and let the
        // rebuild path own any real key change.
        const addType = type.replace(' PRIMARY KEY', '');
        vLog('DB_MIGRATE', `Adding missing column ${table}.${col} (${addType})...`);
        try {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${addType}`);
            added++;
        } catch (e) {
            vLog('DB_MIGRATE_ERR', `Could not add column ${table}.${col}: ${e.message}`);
        }
    }
    return added;
}

/** Brings every table in MIGRATION_COLUMNS up to the current column set. */
function migrateAllTables() {
    let added = 0;
    for (const [table, columns] of Object.entries(MIGRATION_COLUMNS)) added += ensureColumns(table, columns);
    if (added > 0) auditLog('INFO', 'DB_MIGRATE', `Schema migration added ${added} missing column(s) to an older database.`);
    return added;
}

const SCHEMA_SQL = `
    ${buildCreateCardsTableSQL()}
    CREATE INDEX IF NOT EXISTS idx_cards_name ON cards(name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_cards_set ON cards(set_code);
    CREATE INDEX IF NOT EXISTS idx_cards_uuid ON cards(mtgjson_uuid);
    CREATE INDEX IF NOT EXISTS idx_cards_oracle_id ON cards(oracle_id);
    CREATE INDEX IF NOT EXISTS idx_cards_rarity ON cards(rarity);
    CREATE INDEX IF NOT EXISTS idx_cards_cmc ON cards(cmc);
    CREATE INDEX IF NOT EXISTS idx_cards_released ON cards(released_at);
    CREATE INDEX IF NOT EXISTS idx_cards_missing_scry ON cards(scryfall_synced_at);

    CREATE TABLE IF NOT EXISTS card_tags (
        scryfall_id     TEXT,
        tag             TEXT,
        source          TEXT DEFAULT 'metadata',
        PRIMARY KEY (scryfall_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_card_tags_tag ON card_tags(tag);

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
    CREATE INDEX IF NOT EXISTS idx_sales_scryfall ON manapool_sales(scryfall_id);
    CREATE INDEX IF NOT EXISTS idx_sales_date ON manapool_sales(date);
    CREATE INDEX IF NOT EXISTS idx_sales_lookup ON manapool_sales(scryfall_id, date, source_date);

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
// automatically maintains the index — nothing in the ingestion pipelines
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
    CREATE TRIGGER IF NOT EXISTS cards_fts_au AFTER UPDATE ON cards BEGIN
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
module.exports = { CARD_TABLE_COLUMNS, buildCreateCardsTableSQL, MIGRATION_COLUMNS, SCHEMA_SQL, FTS_TRIGGERS_SQL, DB_PRAGMAS };
