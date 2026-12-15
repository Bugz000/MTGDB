'use strict';

const { readCardDump } = require('../card-dump');
const { readCardDetails } = require('../card-details');

function registerCardRoutes(app, {
    getDb,
    route,
    readCardId,
    parseJsonColumns,
    jsonError,
    queueForEnrichmentIfMissing,
    withSalesIndexes = (_db, read) => read(),
    readDump,
    readDetail,
    log,
}) {
    app.get('/api/cards/:scryfallId/dump', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
        function respond(result) {
            if (result.status === 503) res.set('Retry-After', '5');
            if (result.status !== 200) return jsonError(res, result.status, result.error);
            if (result.bytes) {
                const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
                return res.status(200).set('Content-Type', 'application/json; charset=utf-8')
                    .set('Content-Length', String(bytes.length)).end(bytes);
            }
            return res.json(result.body);
        }
        if (!readDump) return respond(readCardDump(getDb(), id, { parseColumns: parseJsonColumns, withSalesIndexes }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readDump(id, { signal: controller.signal }).then((result) => {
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

    app.get('/api/cards/:scryfallId', route((req, res) => {
        const id = readCardId(req, res, jsonError);
        if (!id) return;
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

        if (!readDetail) return respond(readCardDetails(getDb(), id, { parseColumns: parseJsonColumns, withSalesIndexes }));
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.once('close', onClose);
        return readDetail(id, { signal: controller.signal }).then((result) => {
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
