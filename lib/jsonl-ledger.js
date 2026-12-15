'use strict';

const fsSync = require('fs');
const fs = require('fs/promises');
const readline = require('readline');

class JsonlLedger {
    constructor(filePath) {
        this.path = filePath;
        this.chain = Promise.resolve();
    }

    exists() { return fsSync.existsSync(this.path); }

    /** Appends are serialized so concurrent batch flushes cannot interleave lines. */
    append(rows, onError = null) {
        if (!rows || rows.length === 0) return this.chain;
        const lines = rows.map((row) => {
            try { return JSON.stringify(row); }
            catch (error) { return null; }
        }).filter(Boolean).join('\n') + '\n';

        this.chain = this.chain
            .then(() => fs.appendFile(this.path, lines))
            .catch((error) => {
                if (onError) {
                    try { onError(error, rows.length); }
                    catch (callbackError) { /* the reporter must not break the append chain */ }
                }
            });
        return this.chain;
    }

    /** Replays readable rows; malformed rows and read errors resolve with partial progress. */
    replay(onRow) {
        return new Promise((resolve) => {
            let lines = 0;
            let malformed = 0;
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve({ lines, malformed });
            };
            if (!this.exists()) { finish(); return; }

            let input;
            let reader;
            try {
                input = fsSync.createReadStream(this.path);
                reader = readline.createInterface({ input, crlfDelay: Infinity });
            } catch (error) {
                finish();
                return;
            }
            input.on('error', finish);
            reader.on('line', (line) => {
                const trimmed = line.trim();
                if (!trimmed) return;
                try { onRow(JSON.parse(trimmed)); lines++; }
                catch (error) { malformed++; }
            });
            reader.on('close', finish);
            reader.on('error', finish);
        });
    }
}

module.exports = { JsonlLedger };
