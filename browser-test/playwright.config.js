'use strict';

const { defineConfig } = require('@playwright/test');
const path = require('node:path');

module.exports = defineConfig({
    testDir: '.',
    testMatch: '**/*.spec.js',
    workers: 1,
    reporter: 'list',
    use: {
        baseURL: 'http://127.0.0.1:4179',
        headless: true,
    },
    webServer: {
        command: 'node "' + path.join(__dirname, 'server.js') + '"',
        url: 'http://127.0.0.1:4179/__test/state',
        reuseExistingServer: false,
        timeout: 10_000,
    },
});
