'use strict';

const CARD_API_URL = 'https://api.scryfall.com/cards';
const USER_AGENT = 'MTGOracleDaemon/4.0 (self-hosted)';

function createScryfallCardClient({
    limiter,
    fetchImpl = fetch,
    sleepImpl,
    baseUrl = CARD_API_URL,
    timeoutMs = 15000,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
}) {
    return async function fetchCard(scryfallId) {
        const release = await limiter.acquire();
        try {
            const controller = new AbortController();
            const timeout = setTimer(() => controller.abort(), timeoutMs);
            let retryAfter;
            try {
                const response = await fetchImpl(`${baseUrl}/${scryfallId}`, {
                    signal: controller.signal,
                    headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' },
                });
                if (!response.ok) void response.body?.cancel().catch(() => {});
                if (response.status === 429) {
                    const seconds = parseInt(response.headers.get('retry-after') || '2', 10);
                    retryAfter = Number.isFinite(seconds) ? seconds : 2;
                } else {
                    if (response.status === 404) return null;
                    if (!response.ok) throw new Error(`HTTP ${response.status} fetching card ${scryfallId}`);
                    return await response.json();
                }
            } finally {
                clearTimer(timeout);
            }

            await sleepImpl(Math.min(30000, Math.max(1000, retryAfter * 1000)));
            throw new Error('Rate limited by Scryfall (429) — will retry on a later trickle cycle');
        } finally {
            release();
        }
    };
}

module.exports = { createScryfallCardClient, SCRYFALL_USER_AGENT: USER_AGENT };
