'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readCardId(req, res, jsonError) {
    const id = String(req.params.scryfallId || '').toLowerCase();
    if (!UUID_RE.test(id)) {
        jsonError(res, 400, 'Invalid Scryfall ID format.');
        return null;
    }
    return id;
}

function parseJsonColumns(row, keys) {
    for (const key of keys) {
        try { row[key] = row[key] ? JSON.parse(row[key]) : null; }
        catch (error) { row[key] = null; }
    }
    return row;
}

module.exports = { UUID_RE, readCardId, parseJsonColumns };
