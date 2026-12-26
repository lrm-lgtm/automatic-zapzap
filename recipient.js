'use strict';

function normalizeRecipient(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  return digits.slice(0, 15);
}

function validRecipient(value) {
  return /^\d{12,15}$/.test(normalizeRecipient(value));
}

module.exports = { normalizeRecipient, validRecipient };
