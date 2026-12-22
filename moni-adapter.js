'use strict';

function text(value, max = 240) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeMoniEvent(input = {}) {
  const clientCode = text(input.clientCode || input.codigo || input.code, 32);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(clientCode)) throw new Error('invalid_client_code');
  return {
    clientCode,
    occurrence: text(input.occurrence || input.ocorrencia || input.tipo, 120),
    identification: text(input.identification || input.identificacao || input.identificador, 160),
    complement: text(input.complement || input.complemento, 240),
    company: text(input.company || input.empresa, 120),
    timestamp: text(input.timestamp || input.dataHora || new Date().toISOString(), 40),
    source: 'moni'
  };
}

function classifyEvent(event, rules = []) {
  const haystack = [event.occurrence, event.identification, event.complement].join(' ').toLowerCase();
  const match = rules.find((rule) => {
    const pattern = text(rule.pattern || rule.ocorrencia || rule.tipo, 120).toLowerCase();
    return pattern && haystack.includes(pattern);
  });
  if (match) return { action: text(match.action || match.acao, 32) || 'pending', rule: match };
  if (/desarm|arma|disparo|alarme/.test(haystack)) return { action: 'acompanhamento', rule: null };
  return { action: 'pending', rule: null };
}

function buildAgentPlan({ event, client = {}, classification = {}, template = '' }) {
  const action = classification.action || 'pending';
  const message = text(template, 4000)
    .replaceAll('{{CODIGO}}', event.clientCode)
    .replaceAll('{{CLIENTE}}', text(client.name || client.client_name, 120))
    .replaceAll('{{OCORRENCIA}}', event.occurrence);
  return {
    status: 'preview',
    action,
    requiresApproval: true,
    dispatchAllowed: false,
    accountSlug: client.accountSlug || 'monitoramento',
    clientCode: event.clientCode,
    recipient: client.phone ? `${String(client.phone).slice(0, 3)}***` : null,
    cameraRequired: action === 'acompanhamento' || action === 'conclusao',
    messagePreview: message,
    reason: action === 'pending' ? 'Nenhuma regra segura encontrou este evento.' : 'Plano gerado para revisão humana.'
  };
}

module.exports = { normalizeMoniEvent, classifyEvent, buildAgentPlan };
