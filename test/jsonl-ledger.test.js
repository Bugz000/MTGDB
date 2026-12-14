'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonlLedger } = require('../backend/jsonl-ledger');

function createTempDirectory(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-jsonl-ledger-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test('JSONL ledger serializes concurrent appends into complete records', async (t) => {
    const filePath = path.join(createTempDirectory(t), 'ledger.jsonl');
    const ledger = new JsonlLedger(filePath);

    await Promise.all([
        ledger.append([{ id: 1, text: 'first' }, { id: 2, text: 'second' }]),
        ledger.append([{ id: 3, text: 'third' }]),
        ledger.append([{ id: 4, text: 'fourth' }]),
    ]);

    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map(({ id }) => id), [1, 2, 3, 4]);
    assert.equal(ledger.exists(), true);
});

test('JSONL ledger replays readable rows around malformed lines and callback errors', async (t) => {
    const filePath = path.join(createTempDirectory(t), 'ledger.jsonl');
    fs.writeFileSync(filePath, [
        JSON.stringify({ id: 1 }),
        'not-json',
        JSON.stringify({ id: 2 }),
        JSON.stringify({ id: 3 }),
    ].join('\n') + '\n');
    const ledger = new JsonlLedger(filePath);
    const seen = [];

    const result = await ledger.replay((row) => {
        if (row.id === 2) throw new Error('bad replay row');
        seen.push(row.id);
    });

    assert.deepEqual(seen, [1, 3]);
    assert.deepEqual(result, { lines: 2, malformed: 2 });
});

test('JSONL ledger treats a missing file as an empty replay', async (t) => {
    const filePath = path.join(createTempDirectory(t), 'missing.jsonl');
    const ledger = new JsonlLedger(filePath);

    assert.equal(ledger.exists(), false);
    assert.deepEqual(await ledger.replay(() => assert.fail('missing ledger should not replay rows')), { lines: 0, malformed: 0 });
});

test('JSONL ledger reports append failures without breaking the append chain', async (t) => {
    const directory = createTempDirectory(t);
    const filePath = path.join(directory, 'missing-parent', 'ledger.jsonl');
    const ledger = new JsonlLedger(filePath);
    const errors = [];

    await ledger.append([{ id: 1 }], (error, count) => { errors.push([error.code, count]); throw new Error('reporter failed'); });
    await ledger.append([{ id: 2 }], (error, count) => errors.push([error.code, count]));

    assert.deepEqual(errors, [['ENOENT', 1], ['ENOENT', 1]]);
});
