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
            let response;
            try {
                response = await fetchImpl(`${baseUrl}/${scryfallId}`, {
                    signal: controller.signal,
                    headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' },
                });
            } finally {
                clearTimer(timeout);
            }

            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after') || '2', 10);
                await sleepImpl(Math.min(30000, Math.max(1000, retryAfter * 1000)));
                throw new Error('Rate limited by Scryfall (429) — will retry on a later trickle cycle');
            }
            if (response.status === 404) return null;
            if (!response.ok) throw new Error(`HTTP ${response.status} fetching card ${scryfallId}`);
            return await response.json();
        } finally {
            release();
        }
    };
}

module.exports = { createScryfallCardClient, SCRYFALL_USER_AGENT: USER_AGENT };
