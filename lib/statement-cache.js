'use strict';

function createStatementCache({ maxEntries = 128 } = {}) {
    const capacity = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 128;
    const statementsByDatabase = new WeakMap();

    return function prepareCached(db, sql) {
        let statements = statementsByDatabase.get(db);
        if (!statements) {
            statements = new Map();
            statementsByDatabase.set(db, statements);
        }

        const cached = statements.get(sql);
        if (cached) {
            statements.delete(sql);
            statements.set(sql, cached);
            return cached;
        }

        if (statements.size >= capacity) {
            statements.delete(statements.keys().next().value);
        }
        const statement = db.prepare(sql);
        statements.set(sql, statement);
        return statement;
    };
}

module.exports = { createStatementCache };