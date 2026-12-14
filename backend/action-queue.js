'use strict';

function createActionQueue(send) {
    let ready = false;
    const pending = new Set();

    function trySend(action) {
        try { return send(action) !== false; }
        catch { return false; }
    }

    return {
        dispatch(action) {
            if (!ready) {
                pending.add(action);
                return true;
            }
            return trySend(action);
        },
        start() {
            ready = true;
            for (const action of pending) {
                if (trySend(action)) pending.delete(action);
            }
        },
        stop() { ready = false; },
    };
}

module.exports = { createActionQueue };
