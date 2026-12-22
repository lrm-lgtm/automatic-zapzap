const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSlug, sessionPathFor, defaultAccounts, publicAccount } = require('../account-registry');

test('keeps account sessions isolated and central session stable', () => {
  assert.equal(sessionPathFor('central'), '/var/lib/whatsapp-qr/session');
  assert.equal(sessionPathFor('monitoramento'), '/var/lib/whatsapp-qr/sessions/monitoramento');
  assert.throws(() => normalizeSlug('../session'), /invalid_account_slug/);
});

test('public account DTO never exposes session path', () => {
  const row = { slug: 'monitoramento', display_name: 'Monitoramento', role: 'monitoring', session_path: '/secret', enabled: 0, dispatch_enabled: 0, status: 'not_configured' };
  assert.equal(publicAccount(row).session_path, undefined);
});

test('seeds central and monitoramento as separate, disabled dispatch accounts', () => {
  const rows = defaultAccounts('2026-01-01T00:00:00.000Z');
  assert.deepEqual(rows.map((row) => row.slug), ['central', 'monitoramento']);
  assert.equal(rows[1].enabled, 0);
  assert.equal(rows[1].dispatchEnabled, 0);
});
