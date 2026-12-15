'use strict';

const { readCardDump } = require('../card-dump');
const { readCardDetails, readCardSales } = require('../card-details');
const { createResponseBudget } = require('../response-budget');

function parseInteger(value, fallback, min, max) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function registerCardRoutes(app, {
    getDb,
    route,
    readCardId,
    parseJsonColumns,
    jsonError,
    queueForEnrichmentIfMissing,
    withSalesIndexes = (_db, read) => read(),
    readDump,
    coldDump,
    dumpResponseMaxBytes = 64 * 1024 * 1024,
    readDetail,
    readSales,
    coldDetail,
    log,
}) {
    const dumpBudget = createResponseBudget({ maxBytes: dumpResponseMaxBytes });
    app.get('/api/cards/:scryfallId/dump', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        function respond(result) {
            if (result.status === 503) res.set('Retry-After', '5');
            if (result.status !== 200) return jsonError(res, result.status, result.error);
            if (result.bytes) {
                const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
                const release = dumpBudget.reserve(res, bytes.length);
                if (!release) {
                    res.set('Retry-After', '5');
                    return jsonError(res, 503, 'Raw dump responses are busy. Please retry shortly.');
                }
                try {
                    return res.status(200).set('Content-Type', 'application/json; charset=utf-8')
                        .set('Content-Length', String(bytes.length)).end(bytes);
                } catch (error) { release(); throw error; }
            }
            return res.json(result.body);
        }
        if (!readDump) return respond(readCardDump(getDb(), id, { parseColumns: parseJsonColumns, withSalesIndexes }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readDump(id, { signal: controller.signal }).then(async (result) => {
            if (result.status === 404 && coldDump && !controller.signal.aborted) result = (await coldDump(id)) || result;
            if (!controller.signal.aborted) return respond(result);
        }).catch((error) => {
            if (controller.signal.aborted) return;
            if (error.code === 'SEARCH_BUSY') {
                res.set('Retry-After', '5');
                return jsonError(res, 503, 'Raw dump is busy. Please retry shortly.');
            }
            throw error;
        }).finally(() => res.off('close', onClose));
    }));

    app.get('/api/cards/:scryfallId/sales', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        const limit = parseInteger(req.query?.limit, 50, 1, 100);
        const offset = parseInteger(req.query?.offset, 0, 0, 499);
        if (limit === null || offset === null) return jsonError(res, 400, 'Invalid sales page.');
        function respond(result) {
            if (result.status !== 200) return jsonError(res, result.status, result.error);
            if (result.bytes) {
                const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
                return res.status(200).set('Content-Type', 'application/json; charset=utf-8')
                    .set('Content-Length', String(bytes.length)).end(bytes);
            }
            return res.json(result.body);
        }
        if (!readSales) return respond(readCardSales(getDb(), id, { limit, offset, withSalesIndexes }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readSales(id, { signal: controller.signal, limit, offset }).then(result => {
            if (!controller.signal.aborted) return respond(result);
        }).catch(error => {
            if (controller.signal.aborted) return;
            if (error.code === 'SEARCH_BUSY') {
                res.set('Retry-After', '1');
                return jsonError(res, 503, 'Sales history is busy. Please retry shortly.');
            }
            throw error;
        }).finally(() => res.off('close', onClose));
    }));

    app.get('/api/cards/:scryfallId', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        const salesLimit = req.query?.sales_limit === undefined ? null : parseInteger(req.query.sales_limit, null, 1, 100);
        if (req.query?.sales_limit !== undefined && salesLimit === null) return jsonError(res, 400, 'Invalid sales limit.');
        log('QUERY', 'Fetching card details for ' + id);

        function respond(result) {
            if (result.status !== 200) return jsonError(res, result.status, result.error);
            if (result.needsEnrichment) queueForEnrichmentIfMissing(id);
            const { sales, tags, oracle, art, rulings } = result.summary;
            log('QUERY_SUCCESS', 'Card record + ' + sales + ' sales + ' + tags + ' tags (' + oracle + ' oracle, ' + art + ' art) + ' + rulings + ' rulings retrieved.');
            if (result.bytes) {
                const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
                return res.status(200).set('Content-Type', 'application/json; charset=utf-8')
                    .set('Content-Length', String(bytes.length)).end(bytes);
            }
            return res.json(result.body);
        }

        if (!readDetail) return respond(readCardDetails(getDb(), id, { parseColumns: parseJsonColumns, withSalesIndexes, salesLimit }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readDetail(id, { signal: controller.signal, ...(salesLimit === null ? {} : { salesLimit }) }).then(async (result) => {
            if (result.status === 404 && coldDetail && !controller.signal.aborted) result = (await coldDetail(id)) || result;
            if (!controller.signal.aborted) return respond(result);
        }).catch((error) => {
            if (controller.signal.aborted) return;
            if (error.code === 'SEARCH_BUSY') {
                res.set('Retry-After', '1');
                return jsonError(res, 503, 'Card details are busy. Please retry shortly.');
            }
            throw error;
        }).finally(() => res.off('close', onClose));
    }));
}

module.exports = { registerCardRoutes };
