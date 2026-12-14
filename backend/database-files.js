'use strict';

const fsSync = require('node:fs');

function removeDatabaseSidecars(dbPath, unlinkSync = fsSync.unlinkSync) {
    let removed = 0;
    for (const suffix of ['-wal', '-shm']) {
        try {
            unlinkSync(dbPath + suffix);
            removed++;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    return removed;
}

module.exports = { removeDatabaseSidecars };