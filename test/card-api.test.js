'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardApi } = require('../public/card-api');

test('search API encodes query and passes cancellation through', async () => {
    const calls = [];
    const signal = { aborted: false };
    const expected = { object: 'list', data: [] };
    const api = createCardApi(async (url, options) => {
        calls.push({ url, options });
        return { json: async () => expected };
    });

    const result = await api.search('name:"Black Lotus"', 3, { signal });

    assert.equal(calls[0].url, './api/search?q=name%3A%22Black+Lotus%22&page=3');
    assert.equal(calls[0].options.signal, signal);
    assert.equal(result.data, expected);
});

test('card detail and raw dump use separate encoded endpoints', async () => {
    const calls = [];
    const signal = { aborted: false };
    const api = createCardApi(async (url, options) => {
        calls.push({ url, options });
        return { json: async () => ({ success: true, data: {} }) };
    });

    await api.card('abc/def', { signal });
    await api.cardDump('abc/def', { signal });

    assert.deepEqual(calls.map(({ url }) => url), [
        './api/cards/abc%2Fdef',
        './api/cards/abc%2Fdef/dump',
    ]);
    assert.equal(calls[0].options.signal, signal);
    assert.equal(calls[1].options.signal, signal);
});

test('health request bypasses cached status', async () => {
    let call;
    const api = createCardApi(async (url, options) => {
        call = { url, options };
        return { json: async () => ({ success: true, status: 'ONLINE' }) };
    });

    const result = await api.health();

    assert.equal(call.url, './api/health');
    assert.deepEqual(call.options, { cache: 'no-store' });
    assert.equal(result.data.status, 'ONLINE');
});

test('frontend card selection uses the bounded endpoint and defers raw dumps', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const inlineScript = html.split('<script>')[1]?.split('</script>')[0];

    assert.ok(inlineScript, 'inline frontend script is present');
    new vm.Script(inlineScript, { filename: 'public/index.html inline script' });

    const detailStart = inlineScript.indexOf('async function loadCardDetails');
    const dumpStart = inlineScript.indexOf('async function loadCardDump');
    const restoreStart = inlineScript.indexOf('function restoreFromURL');
    assert.ok(detailStart >= 0 && dumpStart > detailStart && restoreStart > dumpStart);
    assert.ok(inlineScript.slice(detailStart, dumpStart).includes('MtgdbCardApi.card('));
    assert.doesNotMatch(inlineScript.slice(detailStart, dumpStart), /cardDump/);
    assert.ok(inlineScript.slice(dumpStart, restoreStart).includes('MtgdbCardApi.cardDump('));
});

test('health requests can be cancelled', async () => {
    const signal = new AbortController().signal;
    let options;
    const api = createCardApi(async (_url, requestOptions) => {
        options = requestOptions;
        return { json: async () => ({}) };
    });
    await api.health({ signal });
    assert.equal(options.signal, signal);
    assert.equal(options.cache, 'no-store');
});

test('sales paging is opt-in and passes cancellation through', async () => {
    const calls = [], signal = {};
    const api = createCardApi(async (url, options) => { calls.push({ url, options }); return { json: async () => ({}) }; });
    await api.card('abc', { signal, salesLimit: 50 });
    await api.cardSales('abc', 50, 50, { signal });
    assert.deepEqual(calls.map(x => x.url), ['./api/cards/abc?sales_limit=50', './api/cards/abc/sales?offset=50&limit=50']);
    assert.ok(calls.every(x => x.options.signal === signal));
});
