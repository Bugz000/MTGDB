'use strict';

const { COLOR_BITS } = require('./color-bits');

// SECTION 15: SCRYFALL-SYNTAX SEARCH QUERY PARSER + SQL COMPILER
// ============================================================================
/**
 * A hand-rolled tokenizer + recursive-descent parser + SQL compiler for a
 * large, practical subset of Scryfall's search grammar, so a query pasted
 * straight from scryfall.com/search generally "just works" here too.
 *
 * COVERED: free text (bare words get FTS5 PREFIX matching per word for
 * narrow "fuzzy" behavior — liliana matches liliana's, never frederick —
 * short (<=3 char) words use exact-token matching instead, since e.g. a
 * "sol*" prefix would otherwise match "Soldier"; "quoted phrases" are exact;
 * consecutive bare words group into one phrase for both matching and
 * name-relevance ranking), !Name/!"Full Name" exact name match, c:/color:,
 * id:/identity: (letters, guild/shard/wedge names, `m` multicolor, `c`
 * colorless, all comparison operators with real superset/subset semantics),
 * t:/type:, o:/oracle:, ft:/flavor:, m:/mana: (real symbol-multiset
 * matching via a registered MANA_MATCH SQL function — "uu" matches any cost
 * containing at least two blue pips, "=" requires an exact symbol-for-
 * symbol match), mv:/cmc:, pow:/power:, tou:/toughness:, loy:/loyalty:
 * (all with full comparison operators), devotion: (pip-count per color),
 * produces: / indicator: (color-mask fields, same operator semantics as
 * color:), r:/rarity: (ordinal comparisons), s:/set:/e:/edition:,
 * cn:/number:, f:/format: and banned:/restricted: (via each card's
 * legalities JSON), is: (a broad set of flags — foil/nonfoil/fullart/
 * textless/promo/variation/reserved/hybrid/split/transform/flip/meld/
 * adventure/modal_dfc/dfc/mdfc/vanilla/spell/permanent/commander/paper/
 * arena/mtgo/digital/funny/extra/colorless/multicolor — falling back to
 * the card_tags table for anything not backed by a dedicated column),
 * a:/artist:, wm:/watermark:, border:, frame:, year:/date:, game:, lang:,
 * layout:, name:, tag:/otag: (checks card_tags AND real oracle_tags),
 * art: (checks real illustration_tags), oracleid:, negation with a leading
 * `-` on any term, boolean OR, implicit AND, parenthesized grouping, and
 * order:/direction:/unique: result modifiers — unique:cards collapses to
 * one row per oracle_id (most recent printing), unique:art collapses to one
 * row per illustration_id, unique:prints (the default here) shows
 * everything, all via a ROW_NUMBER() window rather than a lossy GROUP BY.
 * Default ordering (no explicit order:) is by NAME RELEVANCE when the query
 * has free text (exact name > starts-with > contains > everything else),
 * not plain alphabetical.
 *
 * NOT COVERED (documented honestly rather than silently mishandled):
 * regex oracle search (o:/pattern/), function: (would need a curated
 * functional-reprint mapping this project doesn't have), include:extras,
 * and a few very long-tail operators (cube:, in:, new:, prefer:). Anything
 * unrecognized degrades to a harmless 1=1 (i.e. it's ignored) rather than
 * breaking the whole query.
 *
 * STRUCTURE: the CLAUSE BUILDERS below are standalone pure functions —
 * (column, op, value) in, { sql, params } out — because each genuinely
 * stands alone and they are the part most likely to be reused elsewhere.
 * The tokenize -> parse -> compile PIPELINE is a class, because no one of
 * those steps can do the job alone, they must run in order, and the parser
 * carries real mutable state (cursor position, accumulated free-text terms)
 * that previously lived in closures inside one long function.
 */

// ----------------------------------------------------------------------------
// Clause builders: pure, independent, no parser knowledge.
// ----------------------------------------------------------------------------
const MATCH_ALL = { sql: '1=1', params: [] };
const MATCH_NONE = { sql: '0=1', params: [] };

function stripQuotes(s) {
    if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') return s.substring(1, s.length - 1);
    return s;
}

function numericFieldClause(colName, op, value) {
    const num = parseFloat(value);
    if (!Number.isFinite(num)) return MATCH_ALL;
    return { sql: `${colName} ${op === ':' ? '=' : op} ?`, params: [num] };
}

const RARITY_ORDER = { common: 1, uncommon: 2, rare: 3, special: 4, mythic: 5, bonus: 6 };
const RARITY_CASE_EXPR = `CASE rarity ${Object.entries(RARITY_ORDER).map(([k, n]) => `WHEN '${k}' THEN ${n}`).join(' ')} ELSE 0 END`;

function rarityFieldClause(op, value) {
    const v = value.toLowerCase();
    if (op === ':' || op === '=') return { sql: 'rarity = ?', params: [v] };
    if (op === '<>') return { sql: 'rarity != ?', params: [v] };
    const target = RARITY_ORDER[v];
    if (target === undefined) return { sql: 'rarity = ?', params: [v] };
    return { sql: `${RARITY_CASE_EXPR} ${op} ?`, params: [target] };
}

const COLOR_NAME_MAP = {
    azorius: 1 | 2, dimir: 2 | 4, rakdos: 4 | 8, gruul: 8 | 16, selesnya: 16 | 1,
    orzhov: 1 | 4, izzet: 2 | 8, golgari: 4 | 16, boros: 8 | 1, simic: 16 | 2,
    bant: 1 | 2 | 16, esper: 1 | 2 | 4, grixis: 2 | 4 | 8, jund: 4 | 8 | 16, naya: 8 | 16 | 1,
    abzan: 1 | 4 | 16, jeskai: 1 | 2 | 8, sultai: 2 | 4 | 16, mardu: 1 | 4 | 8, temur: 2 | 8 | 16,
    wubrg: 1 | 2 | 4 | 8 | 16,
    white: 1, blue: 2, black: 4, red: 8, green: 16,
};

function parseColorExpr(value) {
    const v = value.toLowerCase();
    if (COLOR_NAME_MAP[v] !== undefined) return COLOR_NAME_MAP[v];
    let mask = 0;
    for (const ch of v) { const bit = COLOR_BITS[ch.toUpperCase()]; if (bit) mask |= bit; }
    return mask;
}

/** SQLite has no POPCOUNT, so colour-count comparisons are spelled out. */
function popcountExpr(colName) {
    return `((${colName}&1)+((${colName}>>1)&1)+((${colName}>>2)&1)+((${colName}>>3)&1)+((${colName}>>4)&1))`;
}

function colorFieldClause(colName, op, value) {
    const v = value.toLowerCase();
    if (v === 'm' || v === 'multicolor' || v === 'multicolour') return { sql: `${popcountExpr(colName)} >= 2`, params: [] };
    if (v === 'c' || v === 'colorless') return { sql: `${colName} = 0`, params: [] };

    const mask = parseColorExpr(v);
    switch (op) {
        case ':': case '>=': return { sql: `(${colName} & ?) = ?`, params: [mask, mask] };
        case '=': return { sql: `${colName} = ?`, params: [mask] };
        case '<>': return { sql: `${colName} != ?`, params: [mask] };
        case '<=': return { sql: `(${colName} | ?) = ?`, params: [mask, mask] };
        case '>': return { sql: `(${colName} & ?) = ? AND ${colName} != ?`, params: [mask, mask, mask] };
        case '<': return { sql: `(${colName} | ?) = ? AND ${colName} != ?`, params: [mask, mask, mask] };
        default: return MATCH_ALL;
    }
}

/** devotion:u>=3 style — counts non-hybrid pip occurrences of one color in
 * the stored mana_cost string (e.g. "{2}{U}{U}" -> 2 U pips). Hybrid/Phyrexian
 * mana symbols ({U/B}, {U/P}) are NOT counted toward devotion here — a real
 * devotion count would need each symbol parsed individually rather than a
 * plain substring count; this is a documented simplification, not silent
 * wrong behavior. */
function devotionFieldClause(rawValue) {
    const m = String(rawValue).match(/^([wubrgc])\s*(:|>=|<=|!=|<>|=|>|<)?\s*(\d+)?$/i);
    if (!m) return MATCH_ALL;
    const symbol = `{${m[1].toUpperCase()}}`;
    const op = m[2] === '!=' ? '<>' : (m[2] || '>=');
    const num = m[3] !== undefined ? parseInt(m[3], 10) : 1;
    const countExpr = `((LENGTH(COALESCE(mana_cost,'')) - LENGTH(REPLACE(COALESCE(mana_cost,''), '${symbol}', ''))) / ${symbol.length})`;
    return { sql: `${countExpr} ${op === ':' ? '>=' : op} ?`, params: [num] };
}

const IS_FLAG_SQL_MAP = {
    foil: 'foil = 1', nonfoil: 'nonfoil = 1',
    fullart: 'full_art = 1', full: 'full_art = 1',
    textless: 'textless = 1', promo: 'promo = 1', variation: 'variation = 1',
    reserved: 'reserved = 1',
    hybrid: "mana_cost LIKE '%/%'",
    split: "layout = 'split'", transform: "layout = 'transform'", flip: "layout = 'flip'",
    meld: "layout = 'meld'", adventure: "layout = 'adventure'", modal_dfc: "layout = 'modal_dfc'",
    vanilla: "(oracle_text IS NULL OR oracle_text = '')",
    spell: "(type_line LIKE '%Instant%' OR type_line LIKE '%Sorcery%')",
    permanent: "(type_line NOT LIKE '%Instant%' AND type_line NOT LIKE '%Sorcery%')",
    commander: "(type_line LIKE '%Legendary%Creature%' OR oracle_text LIKE '%can be your commander%')",
    dfc: "layout IN ('transform','modal_dfc','double_faced_token','reversible_card')",
    mdfc: "layout = 'modal_dfc'",
    paper: "games LIKE '%paper%'",
    arena: "games LIKE '%arena%'",
    mtgo: "games LIKE '%mtgo%'",
    digital: "(games IS NOT NULL AND games NOT LIKE '%paper%')",
    funny: "set_type = 'funny'",
    extra: "layout IN ('token','emblem','art_series')",
    colorless: 'color_mask = 0',
    multicolor: `${popcountExpr('color_mask')} >= 2`,
};

function isFlagClause(value) {
    const v = value.toLowerCase();
    if (IS_FLAG_SQL_MAP[v]) return { sql: IS_FLAG_SQL_MAP[v], params: [] };
    // Unknown flags fall through to the metadata tag table rather than failing.
    return { sql: 'EXISTS (SELECT 1 FROM card_tags WHERE scryfall_id = cards.scryfall_id AND tag = ?)', params: [v] };
}

function yearFieldClause(op, value) {
    const y = String(parseInt(value, 10)).padStart(4, '0');
    if (op === ':' || op === '=') {
        // A prefix range can use idx_cards_released for ISO dates.
        if (/^\d{4}$/.test(y)) {
            const end = y.slice(0, 3) + String.fromCharCode(y.charCodeAt(3) + 1);
            return { sql: '(released_at >= ? AND released_at < ?)', params: [y, end] };
        }
        return { sql: 'substr(released_at,1,4) = ?', params: [y] };
    }
    if (op === '<>') return { sql: 'substr(released_at,1,4) != ?', params: [y] };
    return { sql: `released_at ${op} ?`, params: [(op === '>' || op === '>=') ? `${y}-12-31` : `${y}-01-01`] };
}

/** Column-scoped FTS5 match against the cards_fts index. */
function ftsClause(columns, ftsQuery) {
    return { sql: 'cards.rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)', params: [`${columns}: ${ftsQuery}`] };
}

/** Exact-phrase FTS match on a single column (o:/ft: style). */
function ftsPhraseClause(column, value) {
    return { sql: 'cards.rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH ?)', params: [`${column}:"${value.replace(/"/g, '""')}"`] };
}

const LIKE_CONTAINS = (col) => (op, value) => ({ sql: `${col} LIKE ? COLLATE NOCASE`, params: [`%${value}%`] });
const EXACT_NOCASE = (col) => (op, value) => ({ sql: `${col} = ? COLLATE NOCASE`, params: [value] });
// `status` is an internal constant, never user input, so inlining it keeps
// the generated SQL identical to what this always produced.
const LEGALITY = (status) => (op, value) => ({ sql: `json_extract(legalities, '$.' || ?) = '${status}'`, params: [value.toLowerCase()] });

// Enumerate distinct metadata tags through the tag index. For unusually
// high cardinality, fall back to the ordinary LIKE scan after a bounded walk.
function metadataTagIdsSql(value) {
    if (value.length < 3 || /[%_]/.test(value)) return 'SELECT scryfall_id FROM card_tags WHERE tag LIKE ?';
    return [
        'SELECT scryfall_id FROM (WITH RECURSIVE pattern(value) AS (VALUES (?)), names(tag,n) AS (',
        'SELECT min(tag),1 FROM card_tags UNION ALL',
        'SELECT (SELECT min(tag) FROM card_tags WHERE tag > names.tag),n+1 FROM names WHERE names.tag IS NOT NULL AND n < 2048)',
        'SELECT scryfall_id FROM card_tags WHERE tag IN (SELECT tag FROM names WHERE tag LIKE (SELECT value FROM pattern))',
        'UNION ALL SELECT ct.scryfall_id FROM (SELECT 1 AS enabled WHERE (SELECT max(n) FROM names) = 2048) AS gate',
        'CROSS JOIN card_tags ct WHERE ct.tag LIKE (SELECT value FROM pattern))',
    ].join(' ');
}

// field name -> (op, value) => { sql, params }. A table rather than a 40-case
// switch: adding an operator is one line, and the shared shapes above mean
// most entries are a single call.
const FIELD_CLAUSE_BUILDERS = {
    color: (op, value) => colorFieldClause('color_mask', op, value),
    identity: (op, value) => colorFieldClause('identity_mask', op, value),
    produces: (op, value) => colorFieldClause('produced_mana_mask', op, value),
    indicator: (op, value) => colorFieldClause('color_indicator_mask', op, value),
    type: LIKE_CONTAINS('type_line'),
    oracle: (op, value) => ftsPhraseClause('oracle_text', value),
    flavor: (op, value) => ftsPhraseClause('flavor_text', value),
    manacost: (op, value) => ({ sql: 'MANA_MATCH(mana_cost, ?, ?) = 1', params: [value, op === ':' ? '>=' : op] }),
    cmc: (op, value) => numericFieldClause('cmc', op, value),
    power: (op, value) => numericFieldClause('power_num', op, value),
    toughness: (op, value) => numericFieldClause('toughness_num', op, value),
    loyalty: (op, value) => numericFieldClause('loyalty_num', op, value),
    rarity: (op, value) => rarityFieldClause(op, value),
    set: EXACT_NOCASE('set_code'),
    number: EXACT_NOCASE('collector_number'),
    format: LEGALITY('legal'),
    banned: LEGALITY('banned'),
    restricted: LEGALITY('restricted'),
    is: (op, value) => isFlagClause(value),
    artist: LIKE_CONTAINS('artist'),
    watermark: EXACT_NOCASE('watermark'),
    border: EXACT_NOCASE('border_color'),
    frame: EXACT_NOCASE('frame'),
    year: (op, value) => yearFieldClause(op, value),
    game: LIKE_CONTAINS('games'),
    lang: EXACT_NOCASE('lang'),
    layout: EXACT_NOCASE('layout'),
    name: LIKE_CONTAINS('name'),
    devotion: (op, value) => devotionFieldClause(value),
    oracleid: (op, value) => ({ sql: 'oracle_id = ?', params: [value] }),
    // BUGFIX: real Tagger data lives in oracle_tags/illustration_tags
    // (Section 12), joined via cards.oracle_id / cards.illustration_id — NOT
    // in card_tags, which only holds metadata-derived tags (keywords, frame
    // effects, etc). Previously `tag:`/`otag:`/`art:` only ever checked
    // card_tags, so real Tagger tags were ingested successfully but never
    // reachable from search or the card detail API. Now checks both sources.
    tag: (op, value) => ({
        sql: 'cards.rowid IN (' +
            'SELECT c.rowid FROM cards c WHERE c.scryfall_id IN (' + metadataTagIdsSql(value) + ') ' +
            'UNION ALL SELECT c.rowid FROM cards c WHERE c.oracle_id IN (SELECT oracle_id FROM oracle_tags WHERE slug LIKE ?) ' +
            'UNION ALL SELECT c.rowid FROM cards c WHERE c.illustration_id IN (SELECT illustration_id FROM illustration_tags WHERE slug LIKE ?))',
        params: [`%${value}%`, `%${value}%`, `%${value}%`],
    }),
    arttag: (op, value) => ({
        sql: 'cards.rowid IN (SELECT c.rowid FROM cards c WHERE c.illustration_id IN ' +
            '(SELECT illustration_id FROM illustration_tags WHERE slug LIKE ?))',
        params: [`%${value}%`],
    }),
};

const FIELD_ALIASES = {
    c: 'color', color: 'color',
    id: 'identity', identity: 'identity', ci: 'identity',
    t: 'type', type: 'type',
    o: 'oracle', oracle: 'oracle', fo: 'oracle',
    m: 'manacost', mana: 'manacost',
    mv: 'cmc', cmc: 'cmc', manavalue: 'cmc',
    pow: 'power', power: 'power',
    tou: 'toughness', toughness: 'toughness',
    loy: 'loyalty', loyalty: 'loyalty',
    r: 'rarity', rarity: 'rarity',
    s: 'set', set: 'set', e: 'set', edition: 'set',
    cn: 'number', number: 'number', collector: 'number',
    f: 'format', format: 'format',
    banned: 'banned', restricted: 'restricted',
    is: 'is', not: 'is',
    a: 'artist', artist: 'artist',
    wm: 'watermark', watermark: 'watermark',
    border: 'border',
    frame: 'frame',
    year: 'year', date: 'year',
    game: 'game',
    lang: 'lang', language: 'lang',
    layout: 'layout',
    name: 'name',
    tag: 'tag', otag: 'tag', art: 'arttag',
    oracleid: 'oracleid',
    ft: 'flavor', flavor: 'flavor',
    produces: 'produces',
    indicator: 'indicator', coloroindicator: 'indicator',
    devotion: 'devotion',
};

const ORDER_COLUMN_MAP = {
    name: 'name COLLATE NOCASE',
    set: 'set_code',
    released: 'released_at',
    rarity: RARITY_CASE_EXPR,
    color: 'color_mask',
    // NULL prices sort last regardless of direction, rather than interleaving.
    usd: 'CASE WHEN price_usd IS NULL THEN 1 ELSE 0 END, price_usd',
    eur: 'CASE WHEN price_eur IS NULL THEN 1 ELSE 0 END, price_eur',
    cmc: 'cmc',
    power: 'power_num',
    toughness: 'toughness_num',
    edhrec: 'edhrec_rank',
    artist: 'artist COLLATE NOCASE',
};
const DESC_BY_DEFAULT = new Set(['usd', 'eur', 'edhrec', 'released']);

/**
 * One compiled search query. Construct it and read whereSql/params/orderSql.
 * Never throws: an unparseable query degrades to "match everything" with
 * `ok: false` and an `error` the route can surface as a warning, rather
 * than 500ing the request.
 */
class ScryfallQuery {
    constructor(rawQuery, onParseError = null) {
        this.raw = rawQuery || '';
        this.ok = true;
        this.error = null;
        this.tokens = [];
        this.pos = 0;
        this.freeTextTerms = [];

        try {
            const { cleanedQuery, order, direction, unique } = ScryfallQuery.extractModifiers(this.raw);
            this.unique = unique;
            this.tokens = ScryfallQuery.tokenize(cleanedQuery);
            this.ast = this.tokens.length === 0 ? { type: 'true' } : this.parseOr();

            const compiled = ScryfallQuery.compile(this.ast);
            this.whereSql = compiled.sql;
            this.params = compiled.params;
            this.freeText = this.freeTextTerms.join(' ').trim();

            const effectiveOrder = order || (this.freeTextTerms.length > 0 ? 'relevance' : 'name');
            this.isRelevanceOrder = effectiveOrder === 'relevance' && !!this.freeText;
            const dir = direction ? (direction === 'desc' ? 'DESC' : 'ASC') : (DESC_BY_DEFAULT.has(effectiveOrder) ? 'DESC' : 'ASC');

            if (this.isRelevanceOrder) {
                // SEARCH RELEVANCE: when the person didn't explicitly ask for an
                // order: and the query contains free text (the common "just type
                // a card name" case), rank by how the match relates to the CARD
                // NAME first — exact, then starts-with, then contains, then
                // everything else (oracle text / type line matches) — before
                // falling back to alphabetical. This directly targets "searching
                // Avacyn surfaces unrelated cards above Avacyn" / "Sol Ring
                // should outrank a card that merely contains the word Ring".
                // The three extra bound params (exact/prefix/substring) go BEFORE
                // the LIMIT/OFFSET params — see orderParams below and the route,
                // which builds the final param list in that exact order.
                this.orderSql = `CASE
                WHEN name = ? COLLATE NOCASE THEN 0
                WHEN name LIKE ? COLLATE NOCASE THEN 1
                WHEN name LIKE ? COLLATE NOCASE THEN 2
                ELSE 3
            END ASC, name COLLATE NOCASE ASC`;
            } else {
                this.orderSql = `${ORDER_COLUMN_MAP[effectiveOrder] || ORDER_COLUMN_MAP.name} ${dir}`;
            }
        } catch (err) {
            onParseError?.('QUERY_PARSE_ERR', `Failed to compile search query "${this.raw}": ${err.message}`);
            this.ok = false;
            this.error = err.message;
            this.whereSql = '1=1';
            this.params = [];
            this.orderSql = 'name COLLATE NOCASE ASC';
            this.unique = 'cards';
            this.freeText = '';
            this.isRelevanceOrder = false;
        }
    }

    /** Extra ORDER BY params, which must be bound after the WHERE params. */
    get orderParams() {
        return this.isRelevanceOrder ? [this.freeText, `${this.freeText}%`, `%${this.freeText}%`] : [];
    }

    // --- modifiers -----------------------------------------------------------
    /**
     * Pulls order:/direction:/unique: out of the raw string before tokenizing.
     * Default is 'prints', NOT Scryfall's own 'cards' default: every matching
     * row is returned as-is, with no collapsing by oracle_id or
     * illustration_id. unique:cards / unique:art remain available as explicit
     * opt-ins via the query string.
     */
    static extractModifiers(rawQuery) {
        let q = rawQuery;
        let order = null;
        let direction = null;
        let unique = 'prints';
        q = q.replace(/\border:(\S+)/gi, (m0, v) => { order = v.toLowerCase(); return ' '; });
        q = q.replace(/\bdirection:(\S+)/gi, (m0, v) => { direction = v.toLowerCase(); return ' '; });
        q = q.replace(/\bunique:(\S+)/gi, (m0, v) => { unique = v.toLowerCase(); return ' '; });
        return { cleanedQuery: q.trim(), order, direction, unique };
    }

    // --- tokenizer -----------------------------------------------------------
    static tokenize(input) {
        const tokens = [];
        const n = input.length;
        let i = 0;

        while (i < n) {
            const ch = input[i];
            if (/\s/.test(ch)) { i++; continue; }
            if (ch === '(') { tokens.push({ type: 'lparen' }); i++; continue; }
            if (ch === ')') { tokens.push({ type: 'rparen' }); i++; continue; }

            let negate = false;
            if (ch === '-' && i + 1 < n && !/\s/.test(input[i + 1]) && input[i + 1] !== '-') { negate = true; i++; }
            let exact = false;
            if (input[i] === '!' && i + 1 < n && !/\s/.test(input[i + 1])) { exact = true; i++; }

            if (input[i] === '"') {
                let j = i + 1;
                let buf = '';
                while (j < n && input[j] !== '"') { buf += input[j]; j++; }
                i = (j < n) ? j + 1 : j;
                tokens.push({ type: 'text', value: buf, negate, exact });
                continue;
            }

            let j = i;
            let buf = '';
            while (j < n && !/\s/.test(input[j]) && input[j] !== '(' && input[j] !== ')') {
                if (input[j] === '"') {
                    buf += input[j]; j++;
                    while (j < n && input[j] !== '"') { buf += input[j]; j++; }
                    if (j < n) { buf += input[j]; j++; }
                    continue;
                }
                buf += input[j]; j++;
            }
            i = j;

            if (buf === '') continue;
            if (buf.toUpperCase() === 'OR' && !negate) { tokens.push({ type: 'or' }); continue; }
            if (buf.toUpperCase() === 'AND' && !negate) continue;   // implicit AND; the keyword is a no-op
            tokens.push({ type: 'word', value: buf, negate, exact });
        }
        return tokens;
    }

    /** Resolves `field:value` into a field node, or falls back to free text. */
    static parseWordToken(raw, negate) {
        const m = raw.match(/^([A-Za-z]+)(:|>=|<=|!=|<>|=|>|<)(.*)$/s);
        if (!m || !FIELD_ALIASES[m[1].toLowerCase()]) {
            return { type: 'freetext', value: stripQuotes(raw), negate };
        }
        return {
            type: 'field',
            field: FIELD_ALIASES[m[1].toLowerCase()],
            op: m[2] === '!=' ? '<>' : m[2],
            value: stripQuotes(m[3]),
            negate,
        };
    }

    // --- recursive-descent parser (uses this.pos / this.freeTextTerms) -------
    peek() { return this.tokens[this.pos]; }
    consume() { return this.tokens[this.pos++]; }

    parseOr() {
        let node = this.parseAnd();
        while (this.peek() && this.peek().type === 'or') {
            this.consume();
            node = { type: 'or', left: node, right: this.parseAnd() };
        }
        return node;
    }

    parseAnd() {
        const terms = [];
        while (this.peek() && this.peek().type !== 'or' && this.peek().type !== 'rparen') {
            const phrase = this.tryParseBareWordPhrase();
            if (phrase) { terms.push(phrase); continue; }

            const term = this.parseTerm();
            if (term && term.type === 'freetext' && term.quoted && !term.exact) this.freeTextTerms.push(term.value);
            terms.push(term);
        }
        if (terms.length === 0) return { type: 'true' };
        return terms.reduce((acc, t) => (acc ? { type: 'and', left: acc, right: t } : t), null);
    }

    /**
     * Greedily groups a run of consecutive, un-negated bare words that DON'T
     * resolve to a recognized field:value clause into a single multi-word
     * freetext phrase ("sol ring" -> one node) instead of two independently
     * ANDed single-word clauses. This is what lets both prefix-matching and
     * name-relevance scoring treat "sol ring" as one query rather than two.
     * Returns null when the cursor isn't on such a run.
     */
    tryParseBareWordPhrase() {
        const cur = this.peek();
        if (!cur || cur.type !== 'word' || cur.negate || cur.exact) return null;
        if (ScryfallQuery.parseWordToken(cur.value, false).type !== 'freetext') return null;

        const words = [];
        while (this.peek() && this.peek().type === 'word' && !this.peek().negate && !this.peek().exact) {
            const probe = ScryfallQuery.parseWordToken(this.peek().value, false);
            if (probe.type !== 'freetext') break;
            words.push(probe.value);
            this.consume();
        }

        const phrase = words.join(' ');
        this.freeTextTerms.push(phrase);
        return { type: 'freetext', value: phrase, negate: false, quoted: false, words };
    }

    parseTerm() {
        const tok = this.peek();
        if (!tok) return { type: 'true' };

        if (tok.type === 'lparen') {
            this.consume();
            const inner = this.parseOr();
            if (this.peek() && this.peek().type === 'rparen') this.consume();
            return inner;
        }
        // `!Name` / `!"Full Name"` — exact card-name match (Scryfall syntax).
        // Its own node type rather than routed through FTS, since it's a
        // precise structured comparison, not a text search.
        if (tok.exact) { this.consume(); return { type: 'exactname', value: tok.value, negate: !!tok.negate }; }
        if (tok.type === 'text') { this.consume(); return { type: 'freetext', value: tok.value, negate: !!tok.negate, quoted: true }; }
        if (tok.type === 'word') { this.consume(); return ScryfallQuery.parseWordToken(tok.value, !!tok.negate); }

        this.consume();
        return { type: 'true' };
    }

    // --- compiler ------------------------------------------------------------
    static negateIf(clause, negate) {
        return negate ? { sql: `NOT (${clause.sql})`, params: clause.params } : clause;
    }

    static compileField(node) {
        const builder = FIELD_CLAUSE_BUILDERS[node.field];
        if (!builder) return MATCH_ALL;
        try { return builder(node.op, node.value); } catch (e) { return MATCH_ALL; }
    }

    static compileFreeText(node) {
        let ftsQuery;
        if (node.quoted) {
            ftsQuery = `"${node.value.replace(/"/g, '""')}"`;
        } else {
            // Bare terms use FTS5 PREFIX matching per word ("liliana" ->
            // "liliana*", matching "Liliana's Contract"), which is the
            // intentionally narrow "fuzzy" behavior requested — it extends the
            // END of a word, it does NOT do edit-distance matching, so
            // "liliana" can never match "frederick". Multi-word bare phrases
            // ("sol ring") were grouped into one node by the parser and become
            // a single space-separated prefix query, which FTS5 treats as an
            // implicit AND of both prefixes.
            const words = (node.words && node.words.length ? node.words : [node.value]);
            const sanitized = words.map((w) => w.replace(/[^A-Za-z0-9'\u00C0-\u024F]/g, '')).filter(Boolean);
            if (sanitized.length === 0) return node.negate ? MATCH_NONE : MATCH_ALL;
            // Short words (<=3 chars) use an EXACT token match instead of a
            // prefix — a prefix like "sol*" matches "Soldier" in type lines
            // (found via live testing: "sol ring" surfaced every Soldier
            // creature mentioning "ring" in its rules text).
            ftsQuery = sanitized.map((w) => (w.length <= 3 ? w : `${w}*`)).join(' ');
        }

        // BUGFIX (found via live testing — "sol ring" pulling in "Ensoul Ring"/
        // "Ring Out"): FTS5's default MATCH semantics let each term in a
        // multi-word query satisfy the match in a DIFFERENT column of the same
        // row (e.g. "sol" hitting oracle_text while "ring" hits name on some
        // unrelated card) — it does not require the terms to co-occur in one
        // field. Column-scoping the same query string into two explicit
        // alternatives (name-only, or the combined rules-text columns) forces
        // every term in a phrase to land together in ONE field, eliminating
        // that cross-column false-positive class entirely while still matching
        // real oracle-text/type-line searches exactly as before.
        return ftsClause('{name}', `${ftsQuery} OR {type_line oracle_text flavor_text}: ${ftsQuery}`);
    }

    static compile(node) {
        if (!node) return MATCH_ALL;
        switch (node.type) {
            case 'true':
                return MATCH_ALL;
            case 'exactname':
                return ScryfallQuery.negateIf({ sql: 'name = ? COLLATE NOCASE', params: [node.value] }, node.negate);
            case 'and': {
                const l = ScryfallQuery.compile(node.left);
                const r = ScryfallQuery.compile(node.right);
                return { sql: `(${l.sql} AND ${r.sql})`, params: [...l.params, ...r.params] };
            }
            case 'or': {
                const l = ScryfallQuery.compile(node.left);
                const r = ScryfallQuery.compile(node.right);
                return { sql: `(${l.sql} OR ${r.sql})`, params: [...l.params, ...r.params] };
            }
            case 'freetext':
                return ScryfallQuery.negateIf(ScryfallQuery.compileFreeText(node), node.negate);
            case 'field':
                return ScryfallQuery.negateIf(ScryfallQuery.compileField(node), node.negate);
            default:
                return MATCH_ALL;
        }
    }

    /**
     * unique: dedup (Scryfall semantics). "cards" collapses multiple prints
     * down to one per oracle_id, keeping the most recently released printing;
     * "art" collapses to one per unique illustration; "prints" shows every
     * matching row. Built as an extra WHERE fragment restricting to the row
     * picked by a ROW_NUMBER() window over the SAME filter, rather than a
     * GROUP BY, so all the normally-selected columns stay available.
     */
    uniqueClause() {
        if (this.unique !== 'art' && this.unique !== 'cards') return MATCH_ALL;
        const groupExpr = this.unique === 'art' ? 'COALESCE(illustration_id, scryfall_id)' : 'COALESCE(oracle_id, scryfall_id)';
        return {
            sql: `scryfall_id IN (
                SELECT scryfall_id FROM (
                    SELECT scryfall_id, ROW_NUMBER() OVER (PARTITION BY ${groupExpr} ORDER BY released_at DESC, scryfall_id DESC) AS rn
                    FROM cards WHERE ${this.whereSql}
                ) WHERE rn = 1
            )`,
            params: [...this.params],
        };
    }

    /** Full WHERE fragment (filter + unique dedup) and its bound params. */
    where() {
        const unique = this.uniqueClause();
        // The window already applies the filter before selecting each representative.
        if (this.unique !== 'prints') return unique;
        return {
            sql: `(${this.whereSql}) AND (${unique.sql})`,
            params: [...this.params, ...unique.params],
        };
    }
}

// ============================================================================

module.exports = { ScryfallQuery };
