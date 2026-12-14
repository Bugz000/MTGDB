'use strict';

function createStatementCache() {
    const statementsByDatabase = new WeakMap();
    return function prepareCached(db, sql) {
        let statements = statementsByDatabase.get(db);
        if (!statements) {
            statements = new Map();
            statementsByDatabase.set(db, statements);
        }
        let statement = statements.get(sql);
        if (!statement) {
            statement = db.prepare(sql);
            statements.set(sql, statement);
        }
        return statement;
    };
}

module.exports = { createStatementCache };