
'use strict';

function registerStatusRoutes(app, { stats, requestRing, getGeneration }) {
    app.get('/api/health', (req, res) => {
        res.json({
            success: true,
            status: stats.dbStatus,
            uptimeSeconds: Math.floor(process.uptime()),
            generation: getGeneration(),
            supervised: typeof process.send === 'function',
        });
    });

    app.get('/api/stats', (req, res) => {
        res.json({ success: true, data: stats, recentRequests: requestRing.slice(-50) });
    });
}

module.exports = { registerStatusRoutes };
