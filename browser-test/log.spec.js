'use strict';

const { test, expect } = require('@playwright/test');
const entry = (id, msg) => ({ id, ts: 1700000000000, tag: 'SYSTEM', msg, color: 'cyan-fg' });

test('live log resets its cursor after a server restart', async ({ page }) => {
    const urls = [];
    await page.clock.install();
    await page.route('**/api/log*', (route) => {
        urls.push(new URL(route.request().url()));
        return route.fulfill({ json: urls.length === 1
            ? { success: true, instance: 'old', latest: 2, reset: false, data: [entry(2, 'old log')] }
            : { success: true, instance: 'new', latest: 3, reset: true, data: [entry(3, 'new log')] } });
    });
    await page.goto('/log');
    await expect(page.locator('#log')).toContainText('old log');
    await page.clock.fastForward(1500);
    await expect(page.locator('#log')).toContainText('new log');
    await expect(page.locator('#log')).not.toContainText('old log');
    expect(urls[1].searchParams.get('since')).toBe('2');
    expect(urls[1].searchParams.get('instance')).toBe('old');
});

test('live log pauses in hidden tabs and resumes when visible', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.addInitScript(() => {
        window.__logHidden = false;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__logHidden });
    });
    await page.route('**/api/log*', (route) => {
        requests++;
        return route.fulfill({ json: { success: true, instance: 'one', latest: requests, reset: false, data: [entry(requests, 'entry ' + requests)] } });
    });
    await page.goto('/log');
    await expect(page.locator('#status')).toHaveText('live');
    await page.evaluate(() => { window.__logHidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    await expect(page.locator('#status')).toHaveText('paused');
    await page.clock.fastForward(30000);
    expect(requests).toBe(1);
    await page.evaluate(() => { window.__logHidden = false; document.dispatchEvent(new Event('visibilitychange')); });
    await expect(page.locator('#log')).toContainText('entry 2');
    expect(requests).toBe(2);
});

test('live log warns when the buffer has wrapped', async ({ page }) => {
    let requests = 0;
    await page.clock.install();
    await page.route('**/api/log*', (route) => {
        requests++;
        return route.fulfill({ json: requests === 1
            ? { success: true, instance: 'one', latest: 1, reset: false, data: [entry(1, 'first')] }
            : { success: true, instance: 'one', latest: 5, reset: false, dropped: 2, data: [entry(4, 'fourth'), entry(5, 'fifth')] } });
    });
    await page.goto('/log');
    await expect(page.locator('#log')).toContainText('first');
    await page.clock.fastForward(1500);
    await expect(page.locator('#log')).toContainText('2 log entries were dropped');
    await expect(page.locator('#log')).toContainText('fifth');
});
