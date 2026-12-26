let csrf = '';
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>'"]/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' }[c]));
async function json(url, options) { const response = await fetch(url, options); const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.detail || data.error || 'Não foi possível concluir'); return data; }
function headers() { return { 'Content-Type':'application/json', 'x-csrf-token':csrf }; }
function formData(form) { return Object.fromEntries(new FormData(form).entries()); }
function go(view) { document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + view)); document.querySelectorAll('[data-go]').forEach((el) => el.classList.toggle('active', el.dataset.go === view)); window.scrollTo({ top:0, behavior:'smooth' }); }
function notice(selector, message, error) { const el = $(selector); el.textContent = message; el.style.color = error ? '#ff9b9b' : '#8ee6b2'; }
async function loadHome() {
  const [status, moni] = await Promise.all([json('/api/status'), json('/api/moni/events')]);
  $('#wa-state').textContent = status.state; $('#dispatch').textContent = status.dispatch_enabled ? 'habilitada' : 'desativada'; $('#moni-count').textContent = moni.events.length;
  $('#connector').textContent = 'WhatsApp: ' + status.state + ' · Comercial / Técnico'; $('#wa-badge').textContent = status.authenticated ? 'Conectado' : 'Atenção'; $('#moni').textContent = moni.events.length ? 'Eventos pendentes: ' + moni.events.length : moni.message;
}
async function loadCampaigns() {
  const rows = await json('/api/campaigns'); $('#queue-count').textContent = rows.length + (rows.length === 1 ? ' item' : ' itens');
  $('#campaigns').innerHTML = rows.length ? rows.map((row) => '<article><b>' + esc(row.title) + '</b><span>' + esc(row.approval_status || row.status) + ' · ' + esc(row.schedule_status || '') + ' · ' + esc(row.scheduled_at) + '</span><small>' + esc(row.message.slice(0, 180)) + '</small>' + ((row.approval_status === 'pending' || row.status === 'draft') ? '<div class="actions"><button onclick="approveCampaign(' + row.id + ')">Aprovar</button><button class="danger" onclick="cancelCampaign(' + row.id + ')">Cancelar</button></div>' : '') + '</article>').join('') : '<div class="empty">Nenhuma mensagem agendada.</div>';
}
async function loadRules() {
  const rows = await json('/api/rules'); $('#rules').innerHTML = rows.length ? rows.map((row) => '<article><b>' + esc(row.name) + '</b><span>Quando encontrar: ' + esc(row.pattern) + ' · ação: ' + esc(row.action) + ' · conta: ' + esc(row.account_slug) + '</span><small>' + (row.enabled ? 'Ativa' : 'Pausada') + ' · ' + esc(row.template) + '</small><div class="actions"><button onclick="toggleRule(' + row.id + ')">' + (row.enabled ? 'Pausar' : 'Ativar') + '</button></div></article>').join('') : '<div class="empty">Nenhuma regra criada. Sem regra, o agente apenas prepara uma prévia para revisão.</div>';
}
async function loadMemories() {
  const rows = await json('/api/memories?account=' + encodeURIComponent($('#memory-account').value)); $('#memories').innerHTML = rows.length ? rows.map((row) => '<article><b>' + esc(row.client_code) + ' · ' + esc(row.client_name || 'Sem nome') + '</b><span>' + esc(row.phone || 'Sem telefone') + '</span><small>' + esc(row.notes || 'Sem notas') + '</small></article>').join('') : '<div class="empty">Nenhuma memória nesta conta.</div>';
}
async function loadContacts() {
  const rows = await json('/api/memories?account=central');
  const options = rows.filter((row) => row.phone).map((row) => ({ label: (row.client_name || row.client_code) + ' · ' + row.phone, value: row.phone }));
  document.querySelectorAll('[data-contact-select]').forEach((select) => {
    select.innerHTML = '<option value="">Escolha um contato salvo</option>' + options.map((item) => '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>').join('');
    select.onchange = () => { const field = select.closest('form').querySelector('input[name="recipients"], input[name="recipient"]'); if (field && select.value) field.value = select.value; };
  });
  $('#client-contacts').innerHTML = options.map((item) => '<option value="' + esc(item.value) + '">' + esc(item.label) + '</option>').join('');
}
function setDateTime(input, date) {
  const pad = (value) => String(value).padStart(2, '0');
  input.value = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}
document.querySelectorAll('[data-time-offset], [data-time-preset]').forEach((button) => button.addEventListener('click', () => {
  const input = button.closest('label').querySelector('input[type="datetime-local"]');
  const date = new Date();
  if (button.dataset.timeOffset) date.setMinutes(date.getMinutes() + Number(button.dataset.timeOffset));
  if (button.dataset.timePreset === 'today-evening') { date.setHours(18, 0, 0, 0); if (date < new Date()) date.setDate(date.getDate() + 1); }
  if (button.dataset.timePreset === 'tomorrow-morning') { date.setDate(date.getDate() + 1); date.setHours(8, 0, 0, 0); }
  setDateTime(input, date);
}));
async function loadAgent() {
  const configs = await json('/api/agents/config'); const cfg = configs[0]; if (!cfg) return;
  const form = $('#agent-config'); form.account.value = cfg.account_slug; form.template.value = cfg.template; form.training_notes.value = cfg.training_notes;
  const runs = await json('/api/agents/runs'); $('#agent-runs').innerHTML = runs.length ? runs.map((row) => '<article><b>' + esc(row.agent_name) + '</b><span>' + esc(row.event_key) + ' · ' + esc(row.status) + ' · ' + esc(row.created_at) + '</span></article>').join('') : '<div class="empty">Nenhuma decisão registrada.</div>';
}
async function loadConversations() {
  const rows = await json('/api/conversations');
  $('#conversation-count').textContent = rows.length + (rows.length === 1 ? ' item' : ' itens');
  $('#conversations').innerHTML = rows.length ? rows.map((row) => '<article><b>#' + row.id + ' · ' + esc(row.title) + '</b><span>' + esc(row.status) + ' · ' + esc(row.approval_status) + ' · ' + esc(row.scheduled_at) + '</span><small>Cliente ' + esc(row.client_code) + ' · ' + esc(row.recipient) + '</small><div class="actions">' + (row.status === 'draft' ? '<button onclick="approveConversation(' + row.id + ')">Aprovar</button>' : '') + (['paused','awaiting_response','approved'].includes(row.status) ? '<button onclick="pauseConversation(' + row.id + ')">Pausar</button>' : '') + (row.status === 'paused' ? '<button onclick="resumeConversation(' + row.id + ')">Retomar</button>' : '') + '</div></article>').join('') : '<div class="empty">Nenhuma conversa criada.</div>';
}
window.approveCampaign = async (id) => { try { await json('/api/campaigns/' + id + '/approve', { method:'POST', headers:headers(), body:'{}' }); await loadCampaigns(); } catch (error) { alert(error.message); } };
window.cancelCampaign = async (id) => { try { await json('/api/campaigns/' + id + '/cancel', { method:'POST', headers:headers(), body:'{}' }); await loadCampaigns(); } catch (error) { alert(error.message); } };
window.toggleRule = async (id) => { try { await json('/api/rules/' + id + '/toggle', { method:'POST', headers:headers(), body:'{}' }); await loadRules(); } catch (error) { alert(error.message); } };
window.approveConversation = async (id) => { try { await json('/api/conversations/' + id + '/approve', { method:'POST', headers:headers(), body:'{}' }); await loadConversations(); } catch (error) { alert(error.message); } };
window.pauseConversation = async (id) => { try { await json('/api/conversations/' + id + '/pause', { method:'POST', headers:headers(), body:JSON.stringify({ reason:'paused_by_operator' }) }); await loadConversations(); } catch (error) { alert(error.message); } };
window.resumeConversation = async (id) => { try { await json('/api/conversations/' + id + '/resume', { method:'POST', headers:headers(), body:'{}' }); await loadConversations(); } catch (error) { alert(error.message); } };
document.querySelectorAll('[data-go]').forEach((button) => button.addEventListener('click', () => go(button.dataset.go)));
$('#logout').onclick = async () => { await fetch('/logout', { method:'POST', headers:headers() }); location.href = '/login'; };
$('#campaign').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); await json('/api/campaigns', { method:'POST', headers:headers(), body:JSON.stringify({ title:data.title, message:data.message, recipients:data.recipients.split(',').map((x) => x.trim()), scheduled_at:new Date(data.scheduled_at).toISOString() }) }); event.target.reset(); notice('#campaign-result', 'Rascunho salvo. Revise na fila e aprove quando estiver correto.'); await loadCampaigns(); } catch (error) { notice('#campaign-result', error.message, true); } };
$('#rule-form').onsubmit = async (event) => { event.preventDefault(); try { await json('/api/rules', { method:'POST', headers:headers(), body:JSON.stringify(formData(event.target)) }); event.target.reset(); notice('#rule-result', 'Regra adicionada.'); await loadRules(); } catch (error) { notice('#rule-result', error.message, true); } };
$('#memory-form').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); await json('/api/memory/' + encodeURIComponent(data.client_code), { method:'PUT', headers:headers(), body:JSON.stringify(data) }); notice('#memory-result', 'Memória salva nesta conta.'); await loadMemories(); } catch (error) { notice('#memory-result', error.message, true); } };
$('#memory-account').onchange = loadMemories;
$('#agent-config').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); await json('/api/agents/config/' + data.name, { method:'PUT', headers:headers(), body:JSON.stringify(data) }); notice('#agent-config-result', 'Configuração do agente salva.'); } catch (error) { notice('#agent-config-result', error.message, true); } };
$('#agent-preview').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); const account = $('#agent-config').account.value; const result = await json('/api/agents/preview', { method:'POST', headers:headers(), body:JSON.stringify({ event:data, account }) }); $('#agent-result').textContent = JSON.stringify(result, null, 2); await loadAgent(); } catch (error) { $('#agent-result').textContent = error.message; } };
$('#conversation-form').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); await json('/api/conversations', { method:'POST', headers:headers(), body:JSON.stringify({ ...data, scheduled_at:new Date(data.scheduled_at).toISOString() }) }); event.target.reset(); notice('#conversation-result', 'Conversa salva como rascunho. Aprove quando estiver conferida.'); await loadConversations(); } catch (error) { notice('#conversation-result', error.message, true); } };
$('#conversation-test').onsubmit = async (event) => { event.preventDefault(); try { const data = formData(event.target); const result = await json('/api/conversations/' + encodeURIComponent(data.conversation_id) + '/inbound', { method:'POST', headers:headers(), body:JSON.stringify({ message:data.message }) }); $('#conversation-test-result').textContent = JSON.stringify(result, null, 2); await loadConversations(); } catch (error) { $('#conversation-test-result').textContent = error.message; } };
async function boot() { const auth = await json('/api/auth/status'); csrf = auth.csrf_token; await Promise.all([loadHome(), loadCampaigns(), loadConversations(), loadRules(), loadMemories(), loadContacts(), loadAgent()]); setInterval(loadHome, 15000); }
boot().catch((error) => { $('#connector').textContent = error.message; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
