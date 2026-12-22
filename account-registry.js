'use strict';

const RESERVED = new Set(['central', 'monitoramento']);

function normalizeSlug(value) {
  const slug = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}$/.test(slug)) throw new Error('invalid_account_slug');
  return slug;
}

function sessionPathFor(slug) {
  const normalized = normalizeSlug(slug);
  return normalized === 'central'
    ? '/var/lib/whatsapp-qr/session'
    : `/var/lib/whatsapp-qr/sessions/${normalized}`;
}

function publicAccount(row) {
  return {
    slug: row.slug,
    display_name: row.display_name,
    role: row.role,
    phone_masked: row.phone_masked || null,
    status: row.status,
    enabled: Boolean(row.enabled),
    dispatch_enabled: Boolean(row.dispatch_enabled),
    last_error: row.last_error || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function defaultAccounts(now = new Date().toISOString()) {
  return [
    { slug: 'central', displayName: 'WhatsApp Comercial / Técnico', role: 'commercial_technical', sessionPath: sessionPathFor('central'), status: 'managed', enabled: 1, dispatchEnabled: 0, now },
    { slug: 'monitoramento', displayName: 'WhatsApp Monitoramento', role: 'monitoring', sessionPath: sessionPathFor('monitoramento'), status: 'not_configured', enabled: 0, dispatchEnabled: 0, now }
  ];
}

module.exports = { RESERVED, normalizeSlug, sessionPathFor, publicAccount, defaultAccounts };
