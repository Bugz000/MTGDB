'use strict';

/** Retry initialization without replacing database files or blocking HTTP startup. */
async function waitForDatabase({ initialize, isStopping, wait, onRetry = () => {}, initialDelayMs = 1000, maxDelayMs = 60000 }) {
    let delay = initialDelayMs;
    while (!isStopping()) {
        let error = null;
        try {
            if (await initialize()) return !isStopping();
        } catch (failure) {
            error = failure;
        }
        if (isStopping()) break;
        onRetry({ delay, error });
        await wait(delay);
        delay = Math.min(maxDelayMs, delay * 2);
    }
    return false;
}

module.exports = { waitForDatabase };
