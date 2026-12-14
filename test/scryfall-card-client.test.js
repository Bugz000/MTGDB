'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createScryfallCardClient } = require('../backend/scryfall-card-client');

const CARD_ID = '00000000-0000-4000-8000-000000000001';

function fakeLimiter() {
    let acquisitions = 0;
    let releases = 0;
    return {
        limiter: {
            async acquire() {
                acquisitions++;
                return () => { releases++; };
            },
        },
        get acquisitions() { return acquisitions; },
        get releases() { return releases; },
    };
}

function response(status, body = null, retryAfter = null) {
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (name) => name === 'retry-after' ? retryAfter : null },
        async json() { return body; },
    };
}

test('Scryfall card client fetches JSON under the limiter with the expected headers', async () => {
    const rate = fakeLimiter();
    const calls = [];
    const card = { id: CARD_ID, name: 'Card' };
    const fetchCard = createScryfallCardClient({
        limiter: rate.limiter,
        sleepImpl: async () => {},
        fetchImpl: async (...args) => { calls.push(args); return response(200, card); },
    });

    assert.deepEqual(await fetchCard(CARD_ID), card);
    assert.equal(calls[0][0], `https://api.scryfall.com/cards/${CARD_ID}`);
    assert.equal(calls[0][1].headers['User-Agent'], 'MTGOracleDaemon/4.0 (self-hosted)');
    assert.equal(calls[0][1].headers.Accept, 'application/json');
    assert.equal(calls[0][1].signal.aborted, false);
    assert.equal(rate.acquisitions, 1);
    assert.equal(rate.releases, 1);
});

test('Scryfall 404 returns null and releases the API slot', async () => {
    const rate = fakeLimiter();
    const fetchCard = createScryfallCardClient({
        limiter: rate.limiter,
        sleepImpl: async () => {},
        fetchImpl: async () => response(404),
    });

    assert.equal(await fetchCard(CARD_ID), null);
    assert.equal(rate.releases, 1);
});

test('Scryfall 429 waits for Retry-After within the cap and remains retryable', async () => {
    const rate = fakeLimiter();
    const delays = [];
    const fetchCard = createScryfallCardClient({
        limiter: rate.limiter,
        sleepImpl: async (milliseconds) => delays.push(milliseconds),
        fetchImpl: async () => response(429, null, '45'),
    });

    await assert.rejects(fetchCard(CARD_ID), /Rate limited by Scryfall \(429\)/);
    assert.deepEqual(delays, [30000]);
    assert.equal(rate.releases, 1);
});

test('Scryfall non-success statuses preserve the HTTP code and release the slot', async () => {
    const rate = fakeLimiter();
    const fetchCard = createScryfallCardClient({
        limiter: rate.limiter,
        sleepImpl: async () => {},
        fetchImpl: async () => response(503),
    });

    await assert.rejects(fetchCard(CARD_ID), new RegExp(`HTTP 503 fetching card ${CARD_ID}`));
    assert.equal(rate.releases, 1);
});

test('Scryfall request timeout aborts its signal and always clears the timer', async () => {
    const rate = fakeLimiter();
    let timeoutMs = 0;
    let clearedTimer = null;
    const fetchCard = createScryfallCardClient({
        limiter: rate.limiter,
        sleepImpl: async () => {},
        setTimer(callback, milliseconds) { timeoutMs = milliseconds; callback(); return 'timer-id'; },
        clearTimer(timer) { clearedTimer = timer; },
        fetchImpl: async (_url, options) => {
            assert.equal(options.signal.aborted, true);
            throw new Error('request aborted');
        },
    });

    await assert.rejects(fetchCard(CARD_ID), /request aborted/);
    assert.equal(timeoutMs, 15000);
    assert.equal(clearedTimer, 'timer-id');
    assert.equal(rate.releases, 1);
});
