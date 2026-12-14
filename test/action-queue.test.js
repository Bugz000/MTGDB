'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createActionQueue } = require('../backend/action-queue');

test('action queue holds unique admin actions until the importer is ready', () => {
    const sent = [];
    const queue = createActionQueue((action) => { sent.push(action); return true; });

    assert.equal(queue.dispatch('scryfall'), true);
    assert.equal(queue.dispatch('scryfall'), true);
    assert.deepEqual(sent, []);
    queue.start();
    assert.deepEqual(sent, ['scryfall']);
});

test('action queue keeps a failed delivery for the next worker start', () => {
    const sent = [];
    let available = false;
    const queue = createActionQueue((action) => {
        sent.push(action);
        return available;
    });

    queue.dispatch('mtgjson');
    queue.start();
    assert.deepEqual(sent, ['mtgjson']);
    available = true;
    queue.stop();
    queue.start();
    assert.deepEqual(sent, ['mtgjson', 'mtgjson']);
});

test('ready action queue dispatches immediately and reports send failure', () => {
    const sent = [];
    const queue = createActionQueue((action) => { sent.push(action); return false; });
    queue.start();
    assert.equal(queue.dispatch('manapool'), false);
    assert.deepEqual(sent, ['manapool']);
});
