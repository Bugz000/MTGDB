'use strict';

const fsSyncDefault = require('node:fs');

function removeDatabaseSidecars(dbPath, unlinkSync = fsSyncDefault.unlinkSync) {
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

/** Preserve the database and its WAL together before attempting recovery. */
function preserveDatabaseFiles(dbPath, stamp, fsSync = fsSyncDefault, label = 'corrupt') {
    const destination = dbPath + '.' + label + '.' + stamp;
    const moved = [];
    try {
        for (const suffix of ['', '-wal', '-shm']) {
            const source = dbPath + suffix;
            if (!fsSync.existsSync(source)) continue;
            const target = destination + suffix;
            if (fsSync.existsSync(target)) throw new Error('Preservation target already exists: ' + target);
            fsSync.renameSync(source, target);
            moved.push([source, target]);
        }
    } catch (error) {
        for (const [source, target] of moved.reverse()) {
            try { fsSync.renameSync(target, source); }
            catch (rollbackError) { error.message += '; could not restore ' + source + ': ' + rollbackError.message; }
        }
        throw error;
    }
    return moved.length ? destination : null;
}

/** Promote a validated snapshot, rolling back the file swap if promotion fails. */
function installDatabaseFile(staged, dbPath, stamp, fsSync = fsSyncDefault) {
    const previous = preserveDatabaseFiles(dbPath, stamp, fsSync, 'pre-restore');
    try {
        fsSync.renameSync(staged, dbPath);
    } catch (error) {
        if (previous) {
            for (const suffix of ['', '-wal', '-shm']) {
                if (!fsSync.existsSync(previous + suffix)) continue;
                try { fsSync.renameSync(previous + suffix, dbPath + suffix); }
                catch (rollbackError) { error.message += '; could not restore ' + dbPath + suffix + ': ' + rollbackError.message; }
            }
        }
        throw error;
    }
    const leftovers = [];
    if (previous) {
        for (const suffix of ['', '-wal', '-shm']) {
            const file = previous + suffix;
            if (!fsSync.existsSync(file)) continue;
            try { fsSync.unlinkSync(file); } catch { leftovers.push(file); }
        }
    }
    return leftovers;
}

module.exports = { removeDatabaseSidecars, preserveDatabaseFiles, installDatabaseFile };