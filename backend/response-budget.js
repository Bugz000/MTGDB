'use strict';

// Bound encoded response buffers held by slow clients. A single oversized response may proceed alone.
function createResponseBudget({ maxBytes = 64 * 1024 * 1024, maxResponses = 16 } = {}) {
    let bytes = 0, responses = 0;
    function reserve(response, size) {
        if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('Invalid response size.');
        if (responses >= maxResponses || (responses > 0 && bytes + size > maxBytes)) return null;
        bytes += size;
        responses++;
        let released = false;
        function release() {
            if (released) return;
            released = true;
            bytes -= size;
            responses--;
            response.off('finish', release);
            response.off('close', release);
        }
        response.once('finish', release);
        response.once('close', release);
        return release;
    }
    return { reserve };
}

module.exports = { createResponseBudget };
