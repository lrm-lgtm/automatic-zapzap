const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMoniEvent, classifyEvent, buildAgentPlan } = require('../moni-adapter');

test('normalizes a MONI occurrence without trusting arbitrary fields', () => {
  const event = normalizeMoniEvent({ codigo: '300-ABC', ocorrencia: '401 - DESARMADO', complemento: '<script>' });
  assert.deepEqual(event, { clientCode: '300-ABC', occurrence: '401 - DESARMADO', identification: '', complement: '<script>', company: '', timestamp: event.timestamp, source: 'moni' });
});

test('classifies known event and produces a no-dispatch preview', () => {
  const event = normalizeMoniEvent({ codigo: '300', ocorrencia: 'ALARME DISPARO' });
  const classification = classifyEvent(event, [{ pattern: 'disparo', action: 'acompanhamento' }]);
  const plan = buildAgentPlan({ event, client: { name: 'Loja Teste', phone: '5511999999999' }, classification, template: 'Boa noite, {{CLIENTE}}. Código {{CODIGO}}: {{OCORRENCIA}}.' });
  assert.equal(plan.action, 'acompanhamento');
  assert.equal(plan.dispatchAllowed, false);
  assert.equal(plan.requiresApproval, true);
  assert.match(plan.messagePreview, /Loja Teste/);
});
