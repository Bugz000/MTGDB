'use strict';

const { ensureSearchRevision } = require('../lib/search-revision');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');
const { applyBenchmarkPageSize } = require('./sqlite-page-size');
const { DB_PRAGMAS, SCHEMA_SQL, FTS_TRIGGERS_SQL } = require('../lib/schema');
const { ScryfallQuery } = require('../lib/search-query');
const { SEARCH_RESULT_COLUMNS } = require('../lib/routes/search');
const { readCardDetails } = require('../lib/card-details');
const { parseJsonColumns, readCardId } = require('../lib/card-utils');
const { createSalesIndexReadGuard } = require('../lib/sales-indexes');
const { createSqliteSearchPool } = require('../lib/sqlite-search-pool');
const { registerImageCacheRoute } = require('../lib/routes/images');

const cards = Number(process.argv[2] || 100000), rounds = Number(process.argv[3] || 20);
if (!Number.isSafeInteger(cards) || cards < 1000 || !Number.isSafeInteger(rounds) || rounds < 3 || rounds > 100) {
    throw new Error('Usage: node bench/http-read-lifecycle.js [cards >= 1000] [rounds 3..100]');
}
const id = i => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0');
function summarize(values, denominator = 1) {
    const s = values.slice().sort((a,b) => a-b), p = n => +s[Math.floor((s.length-1)*n)].toFixed(3);
    return { p50Ms: p(.5), p95Ms: p(.95), p50MicrosecondsPerItem: +(p(.5)*1000/denominator).toFixed(2) };
}
function measure(fn, n = rounds) {
    const values = [];
    let result;
    for (let i = 0; i < n; i++) {
        const start = performance.now();
        result = fn(i);
        values.push(performance.now() - start);
    }
    return { values, result };
}
function request(url, agent) {
    return new Promise((resolve, reject) => {
        http.get(url, { agent }, res => {
            let bytes = 0;
            res.on('data', chunk => { bytes += chunk.length; });
            res.on('end', () => resolve({ status: res.statusCode, bytes }));
            res.on('error', reject);
        }).on('error', reject);
    });
}
async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtgdb-http-read-'));
    const dbPath = path.join(root, 'cards.db'), imageDir = path.join(root, 'images');
    let db, pool, server, agent;
    try {
        fs.mkdirSync(imageDir);
        const image = Buffer.alloc(256 * 1024, 37);
        fs.writeFileSync(path.join(imageDir, 'fixture.jpg'), image);
        db = new Database(dbPath);
        applyBenchmarkPageSize(db);
        for (const pragma of DB_PRAGMAS) db.pragma(pragma);
        db.exec(SCHEMA_SQL);
        ensureSearchRevision(db);
        db.exec("CREATE VIRTUAL TABLE cards_fts USING fts5(name, type_line, oracle_text, flavor_text, content='cards', content_rowid='rowid')");
        db.exec(FTS_TRIGGERS_SQL);
        const insert = db.prepare('INSERT INTO cards(scryfall_id,name,type_line,oracle_text,color_mask,cmc,set_code,rarity,oracle_id,illustration_id,mtgjson_data,scryfall_data,legalities,scryfall_synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
        const sale = db.prepare('INSERT INTO manapool_sales(id,scryfall_id,date,price,condition,foil,language,quantity) VALUES (?,?,?,?,?,?,?,?)');
        const tag = db.prepare('INSERT INTO card_tags(scryfall_id,tag) VALUES (?,?)');
        const cached = db.prepare('INSERT INTO image_cache(scryfall_id,type,face,rel_path,bytes,cached_at) VALUES (?,?,?,?,?,?)');
        const raw = JSON.stringify({ text: 'A realistic card description. '.repeat(100), extra: [1,2,3] });
        const detailIds = Array.from({ length: 32 }, (_, i) => id(i));
        db.transaction(() => {
            for (let i = 0; i < cards; i++) {
                insert.run(id(i), (i % 13 ? 'Card ' : 'Dragon ') + i, i % 3 ? 'Creature' : 'Land',
                    i % 5 ? 'A companion walks.' : 'Flying creature.', i % 5 ? 8 : 1, i % 8,
                    'abc', i % 2 ? 'common' : 'rare', 'oracle-' + i, 'art-' + i,
                    i < 32 ? raw : null, i < 32 ? raw : null, i < 32 ? '{"modern":"legal"}' : null, 1);
                if (i < 32) {
                    for (let j = 0; j < 500; j++) sale.run(i + '-' + j, id(i), j, 1.25, 'NM', 0, 'en', 1);
                    tag.run(id(i), 'flying');
                    cached.run(id(i), 'small', 'front', 'fixture.jpg', image.length, 1);
                }
            }
        })();
        const search = {};
        for (const text of ['t:creature', 'c:r', 'name:dragon', 'o:flying', 'set:abc']) {
            const compile = measure(() => new ScryfallQuery(text));
            const c = compile.result, where = c.where();
            assert.ok(c.ok, text);
            const count = db.prepare('SELECT COUNT(*) cnt FROM cards WHERE ' + where.sql);
            const page = db.prepare('SELECT ' + SEARCH_RESULT_COLUMNS + ' FROM cards WHERE ' + where.sql +
                ' ORDER BY ' + c.orderSql + ' LIMIT ? OFFSET ?');
            const countTime = measure(() => count.get(...where.params).cnt);
            const pageTime = measure(() => page.all(...where.params, ...c.orderParams, 175, 0));
            const encode = measure(() => Buffer.from(JSON.stringify(pageTime.result)));
            search[text] = { matches: countTime.result, returned: pageTime.result.length, bytes: encode.result.length,
                compile: summarize(compile.values), count: summarize(countTime.values, cards),
                page: summarize(pageTime.values, Math.max(1, pageTime.result.length)),
                encode: summarize(encode.values, Math.max(1, pageTime.result.length)) };
        }
        const stages = { card: [], parse: [], sales: [], read: [], encode: [] };
        const readCard = db.prepare('SELECT * FROM cards WHERE scryfall_id = ?');
        const guard = createSalesIndexReadGuard();
        const read = db.transaction(cardId => readCardDetails(db, cardId, {
            readCard(_db, key) { const t = performance.now(); const v = readCard.get(key); stages.card.push(performance.now()-t); return v; },
            parseColumns(row, cols) { const t = performance.now(); const v = parseJsonColumns(row, cols); stages.parse.push(performance.now()-t); return v; },
            withSalesIndexes(db, fn) { const t = performance.now(); const v = guard(db, fn); stages.sales.push(performance.now()-t); return v; },
        }));
        let detailBytes = 0;
        for (let i = 0; i < rounds; i++) {
            const t = performance.now(), result = read(detailIds[i % 32]);
            stages.read.push(performance.now()-t);
            const e = performance.now(), bytes = Buffer.from(JSON.stringify(result.body));
            stages.encode.push(performance.now()-e); detailBytes = bytes.length;
        }
        const detailVariants = {};
        for (const limit of [50, 500]) {
            const readPage = db.transaction(key => readCardDetails(db, key, {
                withSalesIndexes: guard, ...(limit === 50 ? { salesLimit: 50 } : {}),
            }));
            const times = [], sizes = [];
            for (let i = 0; i < rounds; i++) {
                const start = performance.now();
                const body = readPage(detailIds[i % 32]).body;
                const bytes = Buffer.from(JSON.stringify(body));
                times.push(performance.now() - start); sizes.push(bytes.length);
            }
            detailVariants[limit] = { readAndEncode: summarize(times), bytes: sizes[0] };
        }
        const expected = detailIds.map(key => Buffer.byteLength(JSON.stringify(readCardDetails(db, key, { withSalesIndexes: guard }).body)));
        pool = createSqliteSearchPool({ workerPath: path.join(__dirname, '..', 'lib', 'sqlite-card-details-worker.js'),
            dbPath, size: 2, maxPending: 64 });
        await pool.warm();
        const dispatch = [];
        for (let i = 0; i < rounds; i++) {
            const t = performance.now(), result = await pool.query({ cardId: detailIds[i % 32] });
            dispatch.push(performance.now()-t);
            assert.equal(result.bytes.byteLength, expected[i % 32]);
        }
        const pagedDispatch = [];
        for (let i = 0; i < rounds; i++) {
            const t = performance.now(), result = await pool.query({ cardId: detailIds[i % 32], salesLimit: 50 });
            pagedDispatch.push(performance.now() - t);
            const body = JSON.parse(Buffer.from(result.bytes).toString());
            assert.equal(body.data.historical_sales.length, 50);
            assert.equal(body.data.sales_total, 500);
        }
        const lookup = db.prepare('SELECT scryfall_id,type,face,rel_path,bytes,hit_count,last_hit_at,cached_at FROM image_cache WHERE scryfall_id=? AND type=? AND face=?');
        const imageLookup = measure(i => lookup.get(detailIds[i % 32], 'small', 'front'));
        const stat = [];
        for (let i = 0; i < rounds; i++) { const t = performance.now(); await fs.promises.stat(path.join(imageDir, 'fixture.jpg')); stat.push(performance.now()-t); }
        const app = express();
        registerImageCacheRoute(app, {
            getDb: () => db, route: fn => (req,res,next) => Promise.resolve(fn(req,res)).catch(next),
            readCardId, jsonError: (res, status, error) => res.status(status).json({ error }),
            log() {}, stats: { cacheHits: 0, cacheMisses: 0 }, imageCacheDir: imageDir,
            imageCache: { imageTypeSet: new Set(['small']), imageTypes: ['small'],
                recordImageHit: async () => {}, queueImagePreload() {}, evictStaleImage: async () => {} },
            queueForEnrichmentIfMissing() {},
        });
        await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const url = 'http://127.0.0.1:' + server.address().port + '/cache/' + id(0) + '/small.jpg';
        const httpTimes = [];
        for (let i = 0; i < rounds; i++) {
            const t = performance.now(), result = await request(url, agent);
            httpTimes.push(performance.now()-t);
            assert.deepEqual(result, { status: 200, bytes: image.length });
        }
        console.log(JSON.stringify({ benchmark: 'HTTP read lifecycle', cards, rounds, search,
            detail: { bytes: detailBytes, sales: 500, card: summarize(stages.card), parse: summarize(stages.parse),
                salesQuery: summarize(stages.sales), readAll: summarize(stages.read), encode: summarize(stages.encode),
                workerRoundTrip: summarize(dispatch), pagedWorkerRoundTrip: summarize(pagedDispatch), variants: detailVariants },
            image: { bytes: image.length, lookup: summarize(imageLookup.values), stat: summarize(stat), http: summarize(httpTimes) },
            notes: 'Synthetic SQLite data and a local cached image. Search stages are sequential warm SQL timings. Detail readAll includes card, parse, sales and related queries. Worker round trip includes encoding and transfer. Image HTTP includes Express and loopback transfer; stage times overlap.' }, null, 2));
    } finally {
        agent?.destroy();
        if (server) await new Promise(resolve => server.close(resolve));
        await pool?.close();
        db?.close();
        const target = fs.realpathSync(root);
        if (path.dirname(target).toLowerCase() !== fs.realpathSync(os.tmpdir()).toLowerCase() ||
            !path.basename(target).startsWith('mtgdb-http-read-')) throw new Error('Unexpected temp directory');
        fs.rmSync(target, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
