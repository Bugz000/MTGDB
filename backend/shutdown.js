'use strict';

// Stop accepting requests, then allow active responses a short time to finish.
function closeHttpServer(server, timeoutMs = 1000) {
    if (!server) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => server.closeAllConnections?.(), timeoutMs);
        timer.unref?.();
        server.close((error) => {
            clearTimeout(timer);
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
            else resolve();
        });
        server.closeIdleConnections?.();
    });
}

// A failed cleanup must not prevent later resources from being closed.
async function runShutdownSteps(steps, onError = () => {}) {
    for (const [name, close] of steps) {
        try { await close(); }
        catch (error) { onError(name, error); }
    }
}

module.exports = { closeHttpServer, runShutdownSteps };
