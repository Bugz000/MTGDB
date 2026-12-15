'use strict';

function shouldEnableTui({ isMainThread, headless = false, isTTY = false } = {}) {
    return Boolean(isMainThread && !headless && isTTY);
}

module.exports = { shouldEnableTui };