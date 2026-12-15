'use strict';

const { test, expect } = require('@playwright/test');
const cardId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const cardSelector = '[data-card-id="' + cardId + '"]';

test.beforeEach(async ({ request, page }) => {
    await request.post('/__test/reset');
    await page.addInitScript(() => {
        window.__slowSearchAborted = false;
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (input, options = {}) => {
            const url = new URL(typeof input === 'string' ? input : input.url, location.href);
            if (url.pathname === '/api/search' && url.searchParams.get('q') === 'slow' && options.signal) {
                options.signal.addEventListener('abort', () => { window.__slowSearchAborted = true; }, { once: true });
            }
            return nativeFetch(input, options);
        };
    });
});

test('main layout stacks on mobile and splits into columns on desktop', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    const main = page.locator('main');
    await expect(main).toHaveCSS('flex-direction', 'column');
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(main).toHaveCSS('flex-direction', 'row');
});

test('card selection adds URL history and Back restores the query-only view', async ({ page }) => {
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator(cardSelector).waitFor();
    await page.locator(cardSelector).click();

    await expect(page).toHaveURL(new RegExp('card=' + cardId));
    await page.goBack();
    await expect(page).not.toHaveURL(/card=/);
    await expect(page.locator('#formattedTab')).toContainText('Select a card to view complete intelligence');
});

test('a newer search aborts a slow request and keeps the newest result', async ({ page }) => {
    await page.goto('/');
    const search = page.locator('#searchInput');
    const slowRequest = page.waitForRequest((request) => request.url().includes('/api/search?q=slow'));
    await search.fill('slow');
    await slowRequest;

    await search.fill('latest');
    await page.waitForResponse((response) => response.url().includes('/api/search?q=latest'));
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
    await page.waitForFunction(() => window.__slowSearchAborted);

    await page.waitForTimeout(1500);
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
});

test('card selection loads the bounded detail first and the raw dump only on demand', async ({ page }) => {
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator(cardSelector).waitFor();
    await page.locator(cardSelector).click();
    await expect(page.locator('#formattedTab')).toContainText('Test Card');

    let state = await (await page.request.get('/__test/state')).json();
    expect(state.cards).toBe(1);
    expect(state.dumps).toBe(0);

    await page.getByRole('tab', { name: 'Raw Dump' }).click();
    await expect(page.locator('#dumpContainer')).toContainText('raw-dump-loaded');
    state = await (await page.request.get('/__test/state')).json();
    expect(state.dumps).toBe(1);
});

test('search retries while the index is being prepared', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/search?**', async (route) => {
        const query = new URL(route.request().url()).searchParams.get('q');
        if (query === 'indexing' && ++attempts === 1) {
            return route.fulfill({
                status: 503,
                contentType: 'application/json',
                headers: { 'retry-after': '1' },
                body: JSON.stringify({ object: 'error', code: 'search_indexing', details: 'Preparing index' }),
            });
        }
        return route.continue();
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('indexing');
    await expect(page.locator('#resultsGrid')).toContainText('Search index is being prepared');
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
    expect(attempts).toBe(2);
});

test('changing the query cancels a pending search retry', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/search?**', async (route) => {
        const query = new URL(route.request().url()).searchParams.get('q');
        if (query === 'indexing') {
            attempts++;
            return route.fulfill({
                status: 503,
                contentType: 'application/json',
                headers: { 'retry-after': '2' },
                body: JSON.stringify({ object: 'error', code: 'search_indexing', details: 'Preparing index' }),
            });
        }
        return route.continue();
    });
    await page.goto('/');
    const search = page.locator('#searchInput');
    await search.fill('indexing');
    await expect(page.locator('#resultsGrid')).toContainText('Search index is being prepared');
    await search.fill('latest');
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
    await page.waitForTimeout(2200);
    expect(attempts).toBe(1);
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
});

test('a failed result page can be retried without skipping cards', async ({ page }) => {
    const pages = [];
    await page.route('**/api/search?**', async (route) => {
        const current = new URL(route.request().url()).searchParams.get('page');
        pages.push(current);
        if (current === '2' && pages.filter((p) => p === '2').length === 1) {
            return route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ object: 'error', details: 'Temporary failure.' }),
            });
        }
        return route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
                object: 'list',
                data: [{ scryfall_id: current, name: current === '1' ? 'First Page' : 'Second Page' }],
                total_cards: 2,
                has_more: current === '1',
            }),
        });
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('pages');
    await expect(page.locator('#resultsGrid')).toContainText('First Page');
    await page.locator('#resultsGrid').evaluate((grid) => {
        const scroller = grid.closest('.overflow-y-auto');
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 100 });
        scroller.dispatchEvent(new Event('scroll'));
    });
    await page.getByRole('button', { name: /Temporary failure.*Retry/ }).click();
    await expect(page.locator('#resultsGrid')).toContainText('Second Page');
    expect(pages).toEqual(['1', '2', '2']);
});

test('search cards can be opened with Enter and Space', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Search cards' }).fill('lotus');
    const card = page.getByRole('button', { name: 'View Latest Result' });
    await card.focus();
    await card.press('Enter');
    await expect(page).toHaveURL(new RegExp('card=' + cardId));
    await expect(page.locator('#formattedTab')).toContainText('Test Card');
    await page.goBack();
    await card.focus();
    await card.press('Space');
    await expect(page).toHaveURL(new RegExp('card=' + cardId));
});

test('the interface loads its stylesheet locally', async ({ page }) => {
    const external = [];
    page.on('request', (request) => {
        if (!request.url().startsWith('http://127.0.0.1:4179/')) external.push(request.url());
    });
    await page.goto('/');
    await expect(page.locator('link[href="./tailwind.css"]')).toHaveCount(1);
    await expect(page.locator('main')).toHaveCSS('display', 'flex');
    expect(external).toEqual([]);
});

test('card details explain pending sales and the raw dump reports its retry message', async ({ page }) => {
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: {
            card: { scryfall_id: cardId, name: 'Test Card', type_line: 'Artifact' },
            historical_sales: [], sales_pending: true,
        } }),
    }));
    await page.route('**/api/cards/' + cardId + '/dump', (route) => route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'retry-after': '5' },
        body: JSON.stringify({ success: false, error: 'Sales history is being prepared. Please retry shortly.' }),
    }));
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator(cardSelector).click();
    await expect(page.locator('#formattedTab')).toContainText('Sales history is being prepared.');
    await page.getByRole('tab', { name: 'Raw Dump' }).click();
    await expect(page.locator('#dumpContainer')).toContainText('Sales history is being prepared.');
});

test('health indicator distinguishes an open database from searchable cards', async ({ page }) => {
    await page.route('**/api/health', (route) => route.fulfill({
        json: { status: 'ONLINE (WAL)', searchReady: false, sources: { mtgjson: { synced: false } } },
    }));
    await page.goto('/');
    await expect(page.locator('#healthIndicator')).toHaveAttribute('aria-label', 'Preparing card data');
    await expect(page.locator('#healthIndicator')).toHaveClass(/bg-amber-500/);
});

test('health indicator reports search readiness while sources are pending', async ({ page }) => {
    await page.route('**/api/health', (route) => route.fulfill({
        json: { status: 'ONLINE (WAL)', searchReady: true, sources: { mtgjson: { synced: false } } },
    }));
    await page.goto('/');
    await expect(page.locator('#healthIndicator')).toHaveAttribute('aria-label', 'Search ready; sources pending');
    await expect(page.locator('#healthIndicator')).toHaveClass(/bg-emerald-500/);
});

test('health polling backs off after failures and returns to its normal cadence', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route('**/api/health', (route) => {
        requests++;
        return route.fulfill(requests < 3
            ? { status: 503, json: { status: 'OFFLINE' } }
            : { json: { status: 'ONLINE (WAL)', searchReady: true } });
    });
    await page.goto('/');
    const indicator = page.locator('#healthIndicator');
    await expect(indicator).toHaveAttribute('aria-label', 'Database OFFLINE');
    await page.clock.fastForward(29_000);
    expect(requests).toBe(1);
    await page.clock.fastForward(1_000);
    await expect.poll(() => requests).toBe(2);
    await page.clock.fastForward(59_000);
    expect(requests).toBe(2);
    await page.clock.fastForward(1_000);
    await expect(indicator).toHaveAttribute('aria-label', 'Search ready');
    expect(requests).toBe(3);
    await page.clock.fastForward(15_000);
    await expect.poll(() => requests).toBe(4);
});

test('health polling pauses in hidden tabs and resumes immediately when visible', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.addInitScript(() => {
        window.__testHidden = false;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__testHidden });
    });
    await page.route('**/api/health', (route) => {
        requests++;
        return route.fulfill({ json: { status: 'ONLINE (WAL)', searchReady: true } });
    });
    await page.goto('/');
    await expect(page.locator('#healthIndicator')).toHaveAttribute('aria-label', 'Search ready');
    await page.evaluate(() => { window.__testHidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    await page.clock.fastForward(300_000);
    expect(requests).toBe(1);
    await page.evaluate(() => { window.__testHidden = false; document.dispatchEvent(new Event('visibilitychange')); });
    await expect.poll(() => requests).toBe(2);
});

test('selecting the same card again reuses its detail and history entry', async ({ page }) => {
    let requests = 0;
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => { requests++; return route.continue(); });
    await page.goto('/?q=lotus');
    const card = page.locator(cardSelector);
    await card.click();
    await expect(page.locator('#formattedTab')).toContainText('Test Card');
    const historyLength = await page.evaluate(() => history.length);
    await card.click();
    await expect(page.locator('#formattedTab')).toContainText('Test Card');
    expect(requests).toBe(1);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

test('a failed card detail can be retried without adding history entries', async ({ page }) => {
    let requests = 0;
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => {
        requests++;
        return requests === 1 ? route.fulfill({ status: 503, json: { success: false, error: 'Try again' } }) : route.continue();
    });
    await page.goto('/?q=lotus');
    const card = page.locator(cardSelector);
    await card.click();
    await expect(page.locator('#formattedTab')).toContainText('Try again');
    const historyLength = await page.evaluate(() => history.length);
    await card.click();
    await expect(page.locator('#formattedTab')).toContainText('Test Card');
    expect(requests).toBe(2);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

test('pending sales refresh automatically when indexes become ready', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => {
        requests++;
        return route.fulfill({ json: { success: true, data: {
            card: { scryfall_id: cardId, name: 'Test Card', type_line: 'Artifact' },
            sales_pending: requests === 1,
            historical_sales: requests === 1 ? [] : [{ date: 1700000000000, price: 4.5, quantity: 1 }],
        } } });
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await expect(page.locator('#formattedTab')).toContainText('Sales history is being prepared.');
    await page.clock.fastForward(5_000);
    await expect(page.locator('#formattedTab')).not.toContainText('Sales history is being prepared.');
    expect(requests).toBe(2);
    await page.clock.fastForward(60_000);
    expect(requests).toBe(2);
});

test('changing the search cancels pending sales refresh', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => {
        requests++;
        return route.fulfill({ json: { success: true, data: {
            card: { scryfall_id: cardId, name: 'Test Card' }, sales_pending: true, historical_sales: [],
        } } });
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await expect(page.locator('#formattedTab')).toContainText('Sales history is being prepared.');
    await page.locator('#searchInput').fill('');
    await page.clock.fastForward(60_000);
    expect(requests).toBe(1);
    await expect(page.locator('#formattedTab')).toContainText('Select a card');
});

test('busy card details retry after the server delay', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => {
        requests++;
        return requests === 1
            ? route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { success: false, error: 'Busy' } })
            : route.continue();
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await expect(page.locator('#formattedTab')).toContainText('Retrying automatically');
    await page.clock.fastForward(1000);
    await expect(page.locator('#formattedTab')).toContainText('Test Card');
    expect(requests).toBe(2);
});

test('raw dump retries a busy response after the server delay', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route('**/api/cards/' + cardId + '/dump', (route) => {
        requests++;
        return requests === 1
            ? route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { success: false, error: 'Busy' } })
            : route.continue();
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await page.locator('#viewDumpBtn').click();
    await expect(page.locator('#dumpContainer')).toContainText('Retrying automatically');
    await page.clock.fastForward(1000);
    await expect(page.locator('#dumpContainer')).toContainText('raw-dump-loaded');
    expect(requests).toBe(2);
});

test('leaving the raw dump tab cancels its pending retry', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route('**/api/cards/' + cardId + '/dump', (route) => {
        requests++;
        return route.fulfill({ status: 503, headers: { 'retry-after': '5' }, json: { success: false, error: 'Busy' } });
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await page.locator('#viewDumpBtn').click();
    await expect(page.locator('#dumpContainer')).toContainText('Retrying automatically');
    await page.locator('#viewFormattedBtn').click();
    await page.clock.fastForward(10000);
    expect(requests).toBe(1);
    await expect(page.locator('#retryDumpBtn')).toBeHidden();
});

test('raw dump errors offer a manual retry', async ({ page }) => {
    let requests = 0;
    await page.route('**/api/cards/' + cardId + '/dump', (route) => {
        requests++;
        return requests === 1
            ? route.fulfill({ status: 500, json: { success: false, error: 'Dump failed' } })
            : route.continue();
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await page.locator('#viewDumpBtn').click();
    await expect(page.locator('#dumpContainer')).toContainText('Dump failed');
    await page.locator('#retryDumpBtn').click();
    await expect(page.locator('#dumpContainer')).toContainText('raw-dump-loaded');
    expect(requests).toBe(2);
});

test('large sales histories render in batches without fetching the card again', async ({ page }) => {
    let requests = 0;
    await page.route(url => url.pathname === '/api/cards/' + cardId, (route) => {
        requests++;
        return route.fulfill({ json: { success: true, data: {
            card: { scryfall_id: cardId, name: 'Test Card' },
            historical_sales: Array.from({ length: 123 }, (_, i) => ({
                date: 1700000000000 + i, price: i + 1, condition: i === 0 ? '<b>NM</b>' : 'NM',
            })),
        } } });
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator(cardSelector).click();
    const rows = page.locator('[data-sale-row]');
    await expect(rows).toHaveCount(50);
    await expect(rows.first()).toContainText('<b>NM</b>');
    await expect(rows.first().locator('b')).toHaveCount(0);
    await page.getByRole('button', { name: 'Show next 50 sales' }).click();
    await expect(rows).toHaveCount(100);
    await page.getByRole('button', { name: 'Show next 23 sales' }).click();
    await expect(rows).toHaveCount(123);
    await expect(page.locator('[data-more-sales]')).toHaveCount(0);
    expect(requests).toBe(1);
});

test('search retries while the database is starting', async ({ page }) => {
    let attempts = 0;
    await page.route('**/api/search?**', (route) => {
        if (++attempts === 1) return route.fulfill({
            status: 503, headers: { 'retry-after': '1' },
            json: { object: 'error', code: 'search_unavailable', details: 'Database temporarily unavailable.' },
        });
        return route.continue();
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await expect(page.locator('#resultsGrid')).toContainText('Search is busy. Retrying automatically');
    await expect(page.locator(cardSelector)).toBeVisible();
    expect(attempts).toBe(2);
});

test('detail tabs support keyboard navigation and raw copy works on an insecure origin', async ({ page }) => {
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        document.execCommand = (command) => {
            if (command !== 'copy') return false;
            window.__copiedText = document.activeElement.value;
            return true;
        };
    });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    const overview = page.getByRole('tab', { name: 'Overview' });
    const dump = page.getByRole('tab', { name: 'Raw Dump' });
    await expect(overview).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#copyDumpBtn')).toBeDisabled();
    await overview.focus();
    await overview.press('End');
    await expect(dump).toBeFocused();
    await expect(dump).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#dumpContainer')).toContainText('raw-dump-loaded');
    await page.locator('#copyDumpBtn').click();
    await expect(page.locator('#copyDumpStatus')).toHaveText('Copied');
    expect(await page.evaluate(() => window.__copiedText)).toContain('raw-dump-loaded');
    await dump.focus();
    await dump.press('ArrowRight');
    await expect(overview).toBeFocused();
    await expect(overview).toHaveAttribute('aria-selected', 'true');
});

test('switching cards clears the previous raw dump and copy state', async ({ page }) => {
    const other = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    await page.route('**/api/search?**', (route) => route.fulfill({ json: {
        object: 'list', total_cards: 2, has_more: false, data: [
            { scryfall_id: cardId, name: 'First Card' }, { scryfall_id: other, name: 'Second Card' },
        ],
    } }));
    await page.route(new RegExp('/api/cards/[^/]+$'), (route) => {
        const id = new URL(route.request().url()).pathname.split('/').at(-1);
        return route.fulfill({ json: { success: true, data: { card: { scryfall_id: id, name: id } } } });
    });
    await page.route(new RegExp('/api/cards/[^/]+/dump$'), (route) => {
        const id = new URL(route.request().url()).pathname.split('/').at(-2);
        return route.fulfill({ json: { success: true, data: { marker: id } } });
    });
    await page.goto('/?q=cards');
    await page.getByRole('button', { name: 'View First Card' }).click();
    await page.getByRole('tab', { name: 'Raw Dump' }).click();
    await expect(page.locator('#dumpContainer')).toContainText(cardId);
    await page.getByRole('button', { name: 'View Second Card' }).click();
    await expect(page.locator('#copyDumpBtn')).toBeDisabled();
    await page.getByRole('tab', { name: 'Raw Dump' }).click();
    await expect(page.locator('#dumpContainer')).toContainText(other);
    await expect(page.locator('#dumpContainer')).not.toContainText(cardId);
});

test('reduced motion disables decorative card animation', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?q=lotus');
    await page.locator(cardSelector).click();
    await expect(page.locator('#flip-card-inner')).toHaveCSS('transition-duration', '0s');
});

test('changing a query immediately removes stale cards while the new search loads', async ({ page }) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    await page.route('**/api/search?**', async (route) => {
        const query = new URL(route.request().url()).searchParams.get('q');
        if (query === 'held') await gate;
        return route.continue();
    });
    await page.goto('/');
    const search = page.getByRole('textbox', { name: 'Search cards' });
    await search.fill('lotus');
    await expect(page.getByRole('button', { name: 'View Latest Result' })).toBeVisible();
    await search.fill('held');
    await expect(page.getByRole('button', { name: 'View Latest Result' })).toHaveCount(0);
    await expect(page.locator('#resultsGrid')).toHaveAttribute('aria-busy', 'true');
    await expect(page.getByRole('status').filter({ hasText: 'Searching' })).toBeVisible();
    release();
    await expect(page.locator('#resultsGrid')).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
});

test('sorting during the search delay sends only the current search', async ({ page }) => {
    const requests = [];
    page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/search') requests.push(url.search);
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator('#sortSelect').selectOption('name');
    await expect(page.locator('#resultsGrid')).toContainText('Latest Result');
    await page.waitForTimeout(400);
    expect(requests).toHaveLength(1);
    expect(new URLSearchParams(requests[0]).get('q')).toContain('order:name');
});

test('additional result pages can be loaded with a keyboard button', async ({ page }) => {
    const pages = [];
    await page.route('**/api/search?**', async (route) => {
        const current = new URL(route.request().url()).searchParams.get('page');
        pages.push(current);
        return route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
                object: 'list',
                data: [{ scryfall_id: current, name: 'Page ' + current }],
                total_cards: 2,
                has_more: current === '1',
            }),
        });
    });
    await page.goto('/');
    const more = page.getByRole('button', { name: 'Load more cards' });
    await expect(more).toBeHidden();
    await page.locator('#searchInput').fill('pages');
    await expect(more).toBeVisible();
    await more.focus();
    await more.press('Enter');
    await expect(page.getByRole('button', { name: 'View Page 2' })).toBeVisible();
    await expect(more).toBeHidden();
    expect(pages).toEqual(['1', '2']);
});

test('paged sales load on demand and retry without reloading card details', async ({ page }) => {
    let details = 0, pages = 0;
    const sales = (start, count) => Array.from({ length: count }, (_, i) => ({ date: 1700000000000 + start + i, price: start + i + 1 }));
    await page.route(url => url.pathname === '/api/cards/' + cardId, route => {
        details++;
        expect(new URL(route.request().url()).searchParams.get('sales_limit')).toBe('50');
        return route.fulfill({ json: { success: true, data: { card: { scryfall_id: cardId, name: 'Test Card' },
            historical_sales: sales(0, 50), sales_total: 123, sales_next_offset: 50 } } });
    });
    await page.route(url => url.pathname === '/api/cards/' + cardId + '/sales', route => {
        pages++;
        if (pages === 1) return route.fulfill({ status: 503, json: { error: 'busy' } });
        const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
        return route.fulfill({ json: { success: true, data: { historical_sales: sales(offset, Math.min(50, 123-offset)),
            sales_total: 123, sales_next_offset: offset + 50 < 123 ? offset + 50 : null } } });
    });
    await page.goto('/');
    await page.locator('#searchInput').fill('lotus');
    await page.locator(cardSelector).click();
    const rows = page.locator('[data-sale-row]');
    await expect(rows).toHaveCount(50);
    await page.getByRole('button', { name: 'Show next 50 sales' }).click();
    await page.getByRole('button', { name: 'Retry loading sales' }).click();
    await expect(rows).toHaveCount(100);
    await page.getByRole('button', { name: 'Show next 23 sales' }).click();
    await expect(rows).toHaveCount(123);
    await expect(page.locator('[data-more-sales]')).toHaveCount(0);
    expect(details).toBe(1);
    expect(pages).toBe(3);
});
