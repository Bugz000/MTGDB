'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { LIVE_LOG_PAGE } = require('../backend/routes/log');

const root = path.resolve(__dirname, '..');
const cardId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const state = { cards: 0, dumps: 0 };

function json(res, value) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:4179');

    if (url.pathname === '/__test/state') return json(res, state);
    if (url.pathname === '/__test/reset' && req.method === 'POST') {
        Object.assign(state, { cards: 0, dumps: 0 });
        return json(res, { success: true });
    }
    if (url.pathname === '/api/health') return json(res, { status: 'ONLINE' });
    if (url.pathname === '/log') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(LIVE_LOG_PAGE);
    }

    if (url.pathname === '/api/search') {
        const query = url.searchParams.get('q') || '';
        const name = query === 'slow' ? 'Slow Result' : 'Latest Result';
        setTimeout(() => {
            if (!res.destroyed) json(res, {
                object: 'list',
                data: [{ scryfall_id: cardId, name, type_line: 'Artifact', set_code: 'tst', price_usd: '2.50' }],
                total_cards: 1,
                has_more: false,
            });
        }, query === 'slow' ? 1400 : 20);
        return;
    }

    if (url.pathname === '/api/cards/' + cardId) {
        state.cards++;
        return json(res, { success: true, data: { card: { scryfall_id: cardId, name: 'Test Card', type_line: 'Artifact' } } });
    }
    if (url.pathname === '/api/cards/' + cardId + '/dump') {
        state.dumps++;
        return json(res, { success: true, data: { marker: 'raw-dump-loaded', card: { scryfall_id: cardId } } });
    }

    if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return fs.createReadStream(path.join(root, 'public', 'index.html')).pipe(res);
    }
    if (url.pathname === '/tailwind.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        return fs.createReadStream(path.join(root, 'public', 'tailwind.css')).pipe(res);
    }

    if (url.pathname === '/card-api.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return fs.createReadStream(path.join(root, 'public', 'card-api.js')).pipe(res);
    }

    res.writeHead(404);
    res.end('Not found');
});

server.listen(4179, '127.0.0.1');
