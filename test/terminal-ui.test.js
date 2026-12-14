'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldEnableTui } = require('../backend/terminal-ui');

test('interactive main process enables the terminal UI', () => {
    assert.equal(shouldEnableTui({ isMainThread: true, isTTY: true }), true);
});

test('worker threads never create the terminal UI', () => {
    assert.equal(shouldEnableTui({ isMainThread: false, isTTY: true }), false);
});

test('explicit headless mode disables the terminal UI even with a TTY', () => {
    assert.equal(shouldEnableTui({ isMainThread: true, headless: true, isTTY: true }), false);
});

test('non-interactive main processes skip terminal UI work', () => {
    assert.equal(shouldEnableTui({ isMainThread: true, isTTY: false }), false);
});