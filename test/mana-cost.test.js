'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ManaCost } = require('../backend/mana-cost');

test('mana cost parser accepts Scryfall braces and shorthand', () => {
    assert.deepEqual(ManaCost.parse('{2}{U}{U}{R}'), ['2', 'U', 'U', 'R']);
    assert.deepEqual(ManaCost.parse('2uur'), ['2', 'U', 'U', 'R']);
});

test('mana matching compares pip multiplicity independent of order', () => {
    assert.equal(ManaCost.matches('{2}{U}{U}{R}', 'uu', '>='), 1);
    assert.equal(ManaCost.matches('{2}{U}{R}', 'uu', '>='), 0);
    assert.equal(ManaCost.matches('{U}{R}{U}', '{R}{U}{U}', '='), 1);
});

test('exact matching rejects extra, missing, or empty symbols', () => {
    assert.equal(ManaCost.matches('{2}{U}{U}', 'uu', '='), 0);
    assert.equal(ManaCost.matches('{U}', 'uu', '='), 0);
    assert.equal(ManaCost.matches('{U}', '', '>='), 0);
    assert.equal(ManaCost.matches(null, 'u', '>='), 0);
});
