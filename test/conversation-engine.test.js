const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyInbound, buildConversationDecision } = require('../conversation-engine');

test('continues only when an explicit response rule matches', () => {
  const classification = classifyInbound('Tudo certo, obrigado', [{ pattern: 'obrigado', action: 'respond', template: 'Até mais' }]);
  const decision = buildConversationDecision({ message: 'Tudo certo, obrigado', classification, template: 'Obrigado, {{CLIENTE}}.', client: { name: 'Cliente' }, dispatchEnabled: false });
  assert.equal(decision.action, 'respond');
  assert.equal(decision.requiresApproval, true);
  assert.equal(decision.dispatchAllowed, false);
  assert.match(decision.messagePreview, /Cliente/);
});

test('pauses sensitive conversations for a human', () => {
  const classification = classifyInbound('Tem alguém invadindo e preciso da polícia');
  const decision = buildConversationDecision({ message: 'Tem alguém invadindo e preciso da polícia', classification, dispatchEnabled: true });
  assert.equal(decision.status, 'needs_human');
  assert.equal(decision.dispatchAllowed, false);
  assert.equal(decision.messagePreview, null);
});

test('acknowledgement closes without sending another message', () => {
  const classification = classifyInbound('Ok, obrigado');
  const decision = buildConversationDecision({ message: 'Ok, obrigado', classification, dispatchEnabled: true });
  assert.equal(decision.status, 'closed');
  assert.equal(decision.requiresApproval, false);
  assert.equal(decision.messagePreview, null);
});
