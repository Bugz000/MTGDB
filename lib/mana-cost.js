'use strict';

/**
 * Mana-cost SYMBOL-MULTISET matching for m:/mana: search, registered as a
 * SQLite scalar function (SQL has no practical way to compare multisets
 * held in a string on its own).
 *
 * A CLASS, not three loose functions (house rule b / user's rule): the
 * match cannot be done by one function — it needs parsing AND counting AND
 * comparison — and an instance genuinely owns the parsed result, so the
 * card's cost is parsed once per comparison rather than re-scanned by each
 * helper in turn. Handles both curly-brace ("{2}{U}{U}") and shorthand
 * ("2uu") input on the query side; stored card mana_cost is always
 * curly-brace form from Scryfall. `:`/`>=` means "contains at least these
 * symbols" (extras on the card are fine); `=` means an exact
 * symbol-for-symbol match. Replaces an earlier plain case-insensitive
 * string-equality check that only worked if the user happened to type the
 * cost in exactly the stored format and order.
 */
class ManaCost {
    constructor(input) {
        this.symbols = ManaCost.parse(input);
        this.counts = new Map();
        for (const s of this.symbols) this.counts.set(s, (this.counts.get(s) || 0) + 1);
    }
    static parse(str) {
        if (!str) return [];
        const curly = String(str).match(/\{[^}]+\}/g);
        if (curly) return curly.map((s) => s.slice(1, -1).toUpperCase());
        const symbols = [];
        for (const ch of String(str)) {
            if (/[0-9]/.test(ch)) symbols.push(ch);
            else if (/[wubrgcxs]/i.test(ch)) symbols.push(ch.toUpperCase());
        }
        return symbols;
    }
    get size() { return this.counts.size; }
    countOf(symbol) { return this.counts.get(symbol) || 0; }
    /** True when this cost satisfies `query` under `op` ('=' exact, else superset). */
    satisfies(query, op) {
        if (query.size === 0) return false;
        if (op === '=') {
            if (this.size !== query.size) return false;
            for (const [sym, n] of query.counts) if (this.countOf(sym) !== n) return false;
            return true;
        }
        for (const [sym, n] of query.counts) if (this.countOf(sym) < n) return false;
        return true;
    }
    /** SQL-facing entry point: returns 1/0 and never throws. */
    static matches(cardManaCost, queryValue, op) {
        try {
            return new ManaCost(cardManaCost).satisfies(new ManaCost(queryValue), op) ? 1 : 0;
        } catch (e) { return 0; }
    }
}

module.exports = { ManaCost };
