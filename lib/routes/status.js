
'use strict';

function registerStatusRoutes(app, { stats, requestRing, getGeneration, getReadiness }) {
    app.get('/api/health', (req, res) => {
        res.json({
            success: true,
            status: stats.dbStatus,
            uptimeSeconds: Math.floor(process.uptime()),
            generation: getGeneration(),
            supervised: typeof process.send === 'function',
            ...getReadiness?.(),
        });
    });

    app.get('/api/stats', (req, res) => {
        res.json({ success: true, data: stats, recentRequests: requestRing.slice(-50) });
    });
}

module.exports = { registerStatusRoutes };
