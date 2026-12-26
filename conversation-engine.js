'use strict';

const text = (value, max = 4000) => String(value ?? '').trim().slice(0, max);

function classifyInbound(message, rules = []) {
  const body = text(message, 4000);
  const normalized = body.toLowerCase();
  if (!body) return { action: 'human_review', reason: 'empty_message', rule: null };
  if (/pol[ií]cia|emerg[eê]ncia|ameaça|invas[aã]o|assalto|arma|socorro|senha|pagamento|cancelar contrato/.test(normalized)) {
    return { action: 'human_review', reason: 'sensitive_topic', rule: null };
  }
  const match = rules.find((rule) => {
    const pattern = text(rule.pattern, 120).toLowerCase();
    return pattern && normalized.includes(pattern);
  });
  if (match) return { action: text(match.action, 32) || 'respond', reason: 'matched_rule', rule: match };
  if (/ok|obrigad|certo|perfeito|entendi/.test(normalized)) return { action: 'close', reason: 'acknowledgement', rule: null };
  return { action: 'human_review', reason: 'no_safe_rule', rule: null };
}

function buildConversationDecision({ message, classification, template = '', client = {}, dispatchEnabled = false }) {
  const action = classification.action || 'human_review';
  const rendered = text(template || 'Recebemos sua mensagem, {{CLIENTE}}. Vamos verificar e retornaremos em seguida.')
    .replaceAll('{{CLIENTE}}', text(client.name || client.client_name, 120));
  return {
    action,
    status: action === 'respond' ? 'response_ready' : action === 'close' ? 'closed' : 'needs_human',
    requiresApproval: action !== 'close',
    dispatchAllowed: Boolean(dispatchEnabled) && action === 'respond',
    messagePreview: action === 'respond' ? rendered : null,
    reason: classification.reason,
    inboundPreview: text(message, 240)
  };
}

module.exports = { classifyInbound, buildConversationDecision };
