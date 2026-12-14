'use strict';

const RESYNC_ACTIONS = ['mtgjson', 'manapool', 'scryfall', 'heal', 'diskspace'];

function registerAdminRoutes(app, { route, jsonError, log, restore, dispatch }) {
    app.post('/api/admin/restore', route(async (req, res) => {
        log('SYSTEM', 'Manual restore requested via /api/admin/restore.');
        const restored = await restore();
        if (!restored) return jsonError(res, 404, 'No usable snapshot was available to restore from.');
        return res.json({ success: true, message: 'Restored from the most recent usable snapshot.' });
    }));

    app.post('/api/admin/resync/:source', route((req, res) => {
        const source = String(req.params.source || '').toLowerCase();
        if (!RESYNC_ACTIONS.includes(source)) {
            return jsonError(res, 400, `Unknown source. Use one of: ${RESYNC_ACTIONS.join(', ')}.`);
        }
        if (!dispatch(source)) return jsonError(res, 503, 'Background importer is restarting; retry shortly.');
        return res.json({ success: true, message: `${source} resync triggered.` });
    }));
}

module.exports = { registerAdminRoutes };
