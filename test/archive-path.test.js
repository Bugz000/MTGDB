'use strict';

const test = require('node:test');
const { spawnSync } = require('node:child_process');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findLatestArchiveDirectory, findLatestArchiveFile } = require('../bench/archive-path');

test('MTGJSON full-import benchmark discovers the newest archive under configured storage', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-mtgjson-path-'));
    const archiveRoot = path.join(root, 'backup', 'MTGJSON');
    try {
        const older = path.join(archiveRoot, '2026-12-14');
        const newer = path.join(archiveRoot, '2026-12-15');
        fs.mkdirSync(older, { recursive: true });
        fs.mkdirSync(newer, { recursive: true });
        const gzipPath = path.join(older, 'AllPrintings.json.gz');
        const plainPath = path.join(newer, 'AllPrintings.json');
        const card = { identifiers: { scryfallId: '00000000-0000-4000-8000-000000000001' }, uuid: 'mtgjson-path-test', name: 'Dynamic Path Test' };
        const payload = JSON.stringify({ data: [{ cards: [card] }] });
        fs.writeFileSync(gzipPath, zlib.gzipSync(Buffer.from(payload)));
        fs.writeFileSync(plainPath, payload);
        assert.equal(findLatestArchiveFile(archiveRoot, ['AllPrintings.json.gz', 'AllPrintings.json']), plainPath);

        const gzipOnlyRoot = path.join(root, 'gzip-only');
        const gzipOnlyDirectory = path.join(gzipOnlyRoot, '2026-12-16');
        fs.mkdirSync(gzipOnlyDirectory, { recursive: true });
        fs.copyFileSync(gzipPath, path.join(gzipOnlyDirectory, 'AllPrintings.json.gz'));
        assert.equal(findLatestArchiveFile(gzipOnlyRoot, ['AllPrintings.json.gz', 'AllPrintings.json']), path.join(gzipOnlyDirectory, 'AllPrintings.json.gz'));

        const repoRoot = path.resolve(__dirname, '..');
        const env = { ...process.env, MTG_STORAGE_DIR: root };
        delete env.MTGJSON_BATCH_SIZE;
        const run = spawnSync(process.execPath, [path.join(repoRoot, 'bench', 'mtgjson-full-import.js')], {
            cwd: repoRoot, env, encoding: 'utf8',
        });
        assert.equal(run.status, 0, run.stderr);
        const jsonStart = run.stdout.lastIndexOf('\n{');
        assert.notEqual(jsonStart, -1, run.stdout);
        const report = JSON.parse(run.stdout.slice(jsonStart + 1));
        assert.equal(report.source, plainPath);
        assert.equal(report.batchSize, 10000);
        assert.equal(report.cards, 1);
        assert.equal(report.ftsRows, 1);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Scryfall benchmarks discover the newest card archive and newest complete archive set', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-scryfall-path-'));
    const archiveRoot = path.join(root, 'backup', 'Scryfall');
    try {
        fs.mkdirSync(archiveRoot, { recursive: true });
        for (const folder of ['2026-12-14', '2026-12-15', '2026-12-16']) {
            fs.mkdirSync(path.join(archiveRoot, folder));
        }
        for (const folder of ['2026-12-14', '2026-12-15', '2026-12-16']) {
            fs.writeFileSync(path.join(archiveRoot, folder, 'default-cards.jsonl.gz'), 'archive');
        }
        for (const file of ['rulings.jsonl.gz', 'oracle-tags.jsonl.gz', 'art-tags.jsonl.gz']) {
            fs.writeFileSync(path.join(archiveRoot, '2026-12-14', file), 'archive');
            fs.writeFileSync(path.join(archiveRoot, '2026-12-15', file), 'archive');
        }

        const cardArchive = path.join(archiveRoot, '2026-12-16', 'default-cards.jsonl.gz');
        assert.equal(findLatestArchiveFile(archiveRoot, 'default-cards.jsonl.gz'), cardArchive);
        assert.equal(findLatestArchiveDirectory(archiveRoot, [
            'default-cards.jsonl.gz', 'rulings.jsonl.gz', 'oracle-tags.jsonl.gz', 'art-tags.jsonl.gz',
        ]), path.join(archiveRoot, '2026-12-15'));
        assert.equal(findLatestArchiveDirectory(archiveRoot, ['missing.jsonl.gz']), null);

        const card = { id: '00000000-0000-4000-8000-000000000001', name: 'Path Test' };
        fs.writeFileSync(cardArchive, zlib.gzipSync(Buffer.from(JSON.stringify(card) + String.fromCharCode(10))));
        const repoRoot = path.resolve(__dirname, '..');
        const run = spawnSync(process.execPath, [path.join(repoRoot, 'bench', 'scryfall-archive.js')], {
            cwd: repoRoot,
            env: { ...process.env, MTG_STORAGE_DIR: root },
            encoding: 'utf8',
        });
        assert.equal(run.status, 0, run.stderr);
        const report = JSON.parse(run.stdout);
        assert.equal(report.archivePath, cardArchive);
        assert.equal(report.samples[0].parseAndMap.records, 1);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
