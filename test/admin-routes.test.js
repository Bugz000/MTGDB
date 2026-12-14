'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminRoutes } = require('../backend/routes/admin');

function setup({ restore = async () => true, dispatch = () => true } = {}) {
    const routes = new Map();
    const logs = [];
    const app = { post(path, handler) { routes.set(path, handler); } };
    const jsonError = (res, status, error) => res.status(status).json({ success: false, error });
    registerAdminRoutes(app, {
        route: (handler) => handler,
        jsonError,
        log: (tag, message) => logs.push({ tag, message }),
        restore,
        dispatch,
    });
    return { routes, logs };
}
function response() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test('resync action allowlist is case-insensitive and reports completion trigger', () => {
    const actions = [];
    const { routes } = setup({ dispatch: (action) => { actions.push(action); return true; } });
    const res = response();
    routes.get('/api/admin/resync/:source')({ params: { source: 'SCRYFALL' } }, res);
    assert.deepEqual(actions, ['scryfall']);
    assert.deepEqual(res.body, { success: true, message: 'scryfall resync triggered.' });
});

test('resync rejects unknown sources and reports an unavailable worker', () => {
    const { routes } = setup({ dispatch: () => false });
    const unknown = response();
    routes.get('/api/admin/resync/:source')({ params: { source: 'unknown' } }, unknown);
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.body.error, /mtgjson, manapool, scryfall, heal, diskspace/);

    const unavailable = response();
    routes.get('/api/admin/resync/:source')({ params: { source: 'heal' } }, unavailable);
    assert.equal(unavailable.statusCode, 503);
    assert.equal(unavailable.body.error, 'Background importer is restarting; retry shortly.');
});

test('restore reports both unavailable snapshots and successful restore', async () => {
    const { routes } = setup({ restore: async () => false });
    const handler = routes.get('/api/admin/restore');
    const missing = response();
    await handler({}, missing);
    assert.equal(missing.statusCode, 404);

    const successRoutes = setup({ restore: async () => true }).routes;
    const success = response();
    await successRoutes.get('/api/admin/restore')({}, success);
    assert.deepEqual(success.body, { success: true, message: 'Restored from the most recent usable snapshot.' });
});
