const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRecipient, validRecipient } = require('../recipient');

test('normalizes Brazilian local phone with punctuation', () => {
  assert.equal(normalizeRecipient('(19) 3853-2230'), '551938532230');
  assert.equal(normalizeRecipient('19 3853 2230'), '551938532230');
});

test('keeps an international phone stable and rejects incomplete numbers', () => {
  assert.equal(normalizeRecipient('551938532230'), '551938532230');
  assert.equal(validRecipient('551938532230'), true);
  assert.equal(validRecipient('19 3853-2230'), true);
  assert.equal(validRecipient('38532230'), false);
});
