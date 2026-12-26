const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const QRCode = require('qrcode');
const sqlite3 = require('sqlite3').verbose();
const { Client, LocalAuth } = require('whatsapp-web.js');
const auth = require('./auth');
const { trustedProxySetting } = require('./security');
const integrationApi = require('./integration-api');
const { normalizeMoniEvent, classifyEvent, buildAgentPlan } = require('./moni-adapter');
const { classifyInbound, buildConversationDecision } = require('./conversation-engine');
const { normalizeSlug, sessionPathFor, publicAccount, defaultAccounts } = require('./account-registry');

const app = express();
app.set('trust proxy', trustedProxySetting(process.env.WHATSAPP_CONTROL_TRUSTED_PROXY_IPS));
const port = Number(process.env.PORT || 8788);
const db = new sqlite3.Database('/var/lib/whatsapp-qr/campaigns.sqlite3');
let state = 'starting';
let qrDataUrl = null;
let lastError = null;
let dispatching = false;

const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function (err) { err ? reject(err) : resolve(this); }));
const all = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
const get = (sql, params = []) => new Promise((resolve, reject) => db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const nowIso = () => new Date().toISOString();
const validRecipient = (value) => /^\d{8,15}$/.test(String(value || ''));
const contentHash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dispatchEnabled = process.env.WHATSAPP_CONTROL_ENABLE_DISPATCH === 'true';

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,message TEXT NOT NULL,recipients_json TEXT NOT NULL,scheduled_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',created_at TEXT NOT NULL,approved_at TEXT,started_at TEXT,finished_at TEXT,result_json TEXT,revision INTEGER NOT NULL DEFAULT 1,approval_status TEXT NOT NULL DEFAULT 'pending',schedule_status TEXT NOT NULL DEFAULT 'unscheduled',delivery_status TEXT NOT NULL DEFAULT 'idle',approved_revision INTEGER,content_hash TEXT,approved_content_hash TEXT,approval_snapshot_json TEXT,approved_by TEXT,cancelled_at TEXT)`);
  for (const column of [
    ['revision', 'INTEGER NOT NULL DEFAULT 1'],
    ['approval_status', "TEXT NOT NULL DEFAULT 'pending'"],
    ['schedule_status', "TEXT NOT NULL DEFAULT 'unscheduled'"],
    ['delivery_status', "TEXT NOT NULL DEFAULT 'idle'"],
    ['approved_revision', 'INTEGER'],
    ['content_hash', 'TEXT'],
    ['approved_content_hash', 'TEXT'],
    ['approval_snapshot_json', 'TEXT'],
    ['approved_by', 'TEXT'],
    ['cancelled_at', 'TEXT'],
    ['source', 'TEXT'],
    ['external_id', 'TEXT']
  ]) db.run(`ALTER TABLE campaigns ADD COLUMN ${column[0]} ${column[1]}`, () => {});
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_source_external ON campaigns(source,external_id) WHERE source IS NOT NULL AND external_id IS NOT NULL');
  db.run("UPDATE campaigns SET approval_status=CASE WHEN status='approved' THEN 'approved' WHEN status='cancelled' THEN 'revoked' ELSE COALESCE(approval_status,'pending') END, schedule_status=CASE WHEN status IN ('approved','sending','finished') THEN 'scheduled' WHEN status='cancelled' THEN 'cancelled' ELSE CASE WHEN scheduled_at IS NOT NULL THEN 'scheduled' ELSE 'unscheduled' END END, delivery_status=CASE WHEN status='sending' THEN 'sending' WHEN status='finished' THEN 'completed' WHEN status='cancelled' THEN 'idle' ELSE COALESCE(delivery_status,'idle') END, revision=COALESCE(revision,1), content_hash=COALESCE(content_hash,'legacy')");
  db.run(`CREATE TABLE IF NOT EXISTS whatsapp_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT,slug TEXT NOT NULL UNIQUE,display_name TEXT NOT NULL,role TEXT NOT NULL,phone_masked TEXT,session_path TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'not_configured',enabled INTEGER NOT NULL DEFAULT 0,dispatch_enabled INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS client_memories (id INTEGER PRIMARY KEY AUTOINCREMENT,account_slug TEXT NOT NULL,client_code TEXT NOT NULL,client_name TEXT,phone TEXT,notes TEXT,preferences_json TEXT,updated_at TEXT NOT NULL,UNIQUE(account_slug,client_code))`);
  db.run(`CREATE TABLE IF NOT EXISTS agent_runs (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_name TEXT NOT NULL,account_slug TEXT NOT NULL,event_key TEXT NOT NULL,input_json TEXT NOT NULL,decision_json TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,completed_at TEXT)`);
  db.run(`CREATE TABLE IF NOT EXISTS response_rules (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,pattern TEXT NOT NULL,action TEXT NOT NULL,account_slug TEXT NOT NULL DEFAULT 'monitoramento',template TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS agent_configs (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE,account_slug TEXT NOT NULL,template TEXT NOT NULL,training_notes TEXT NOT NULL DEFAULT '',enabled INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS conversations (id INTEGER PRIMARY KEY AUTOINCREMENT,account_slug TEXT NOT NULL,client_code TEXT NOT NULL,recipient TEXT NOT NULL,title TEXT NOT NULL,initial_message TEXT NOT NULL,scheduled_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',approval_status TEXT NOT NULL DEFAULT 'pending',paused_reason TEXT,created_at TEXT NOT NULL,approved_at TEXT,started_at TEXT,updated_at TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS conversation_messages (id INTEGER PRIMARY KEY AUTOINCREMENT,conversation_id INTEGER NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL,decision_json TEXT,created_at TEXT NOT NULL)`);
  db.run("INSERT OR IGNORE INTO agent_configs (name,account_slug,template,training_notes,enabled,updated_at) VALUES (?,?,?,?,?,?)", ['moni-event-agent', 'monitoramento', 'Boa noite, {{CLIENTE}}. Estamos em acompanhamento do evento {{OCORRENCIA}}. Código {{CODIGO}}.', 'Sempre exigir revisão humana. Nunca inventar evento, câmera ou conclusão.', 1, nowIso()]);
  for (const seed of defaultAccounts()) db.run('INSERT OR IGNORE INTO whatsapp_accounts (slug,display_name,role,session_path,status,enabled,dispatch_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', [seed.slug, seed.displayName, seed.role, seed.sessionPath, seed.status, seed.enabled, seed.dispatchEnabled, seed.now, seed.now]);
  db.run("UPDATE whatsapp_accounts SET display_name='WhatsApp Comercial / Técnico', role='commercial_technical' WHERE slug='central' AND role='central'");
});

async function observeInboundMessage(sender, message) {
  const recipient = String(sender || '').replace(/\D/g, '').slice(0, 15);
  if (!validRecipient(recipient) || !message) return;
  const conversation = await get("SELECT * FROM conversations WHERE recipient=? AND status IN ('approved','awaiting_response') ORDER BY datetime(updated_at) DESC LIMIT 1", [recipient]);
  if (!conversation) return;
  const rules = await all('SELECT pattern,action,template FROM response_rules WHERE account_slug=? AND enabled=1 ORDER BY id', [conversation.account_slug]);
  const agent = await get('SELECT template FROM agent_configs WHERE name=? AND account_slug=? AND enabled=1', ['moni-event-agent', conversation.account_slug]);
  const clientMemory = await get('SELECT client_name,phone FROM client_memories WHERE account_slug=? AND client_code=?', [conversation.account_slug, conversation.client_code]);
  const classification = classifyInbound(message, rules);
  const decision = buildConversationDecision({ message, classification, template: classification.rule?.template || agent?.template, client: clientMemory || {}, dispatchEnabled });
  const status = decision.status === 'closed' ? 'closed' : decision.status === 'needs_human' ? 'paused' : 'awaiting_response';
  const stamp = nowIso();
  await run('INSERT INTO conversation_messages (conversation_id,direction,body,decision_json,created_at) VALUES (?,?,?,?,?)', [conversation.id, 'inbound', String(message).slice(0, 4000), JSON.stringify(decision), stamp]);
  await run('UPDATE conversations SET status=?,paused_reason=?,updated_at=? WHERE id=?', [status, decision.status === 'needs_human' ? decision.reason : null, stamp, conversation.id]);
  console.log(`conversation ${conversation.id} inbound observed; next=${status}; dispatch=${dispatchEnabled}`);
}

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: '/var/lib/whatsapp-qr/session' }),
  puppeteer: { headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }
});

client.on('qr', async (qr) => { state = 'awaiting_qr_scan'; qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 420 }); });
client.on('authenticated', () => { state = 'authenticated'; qrDataUrl = null; console.log('whatsapp authenticated'); });
client.on('ready', () => { state = 'ready'; qrDataUrl = null; console.log('whatsapp ready'); });
client.on('loading_screen', (percent, message) => console.log(`whatsapp loading ${percent}% ${message}`));
client.on('change_state', (nextState) => console.log(`whatsapp state ${nextState}`));
client.on('remote_session_saved', () => console.log('whatsapp session saved'));
client.on('auth_failure', (message) => { state = 'auth_failure'; lastError = String(message); console.error('whatsapp auth failure', message); });
client.on('disconnected', (reason) => { state = 'disconnected'; lastError = String(reason); console.error('whatsapp disconnected', reason); });
client.on('message', (message) => observeInboundMessage(message.from, message.body).catch((error) => console.error('conversation inbound error', error.message)));

app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false }));
const integrationOrigins=new Set(String(process.env.WHATSAPP_CONTROL_INTEGRATION_ORIGINS||'https://lrm-campo-pessoal.netlify.app').split(',').map(x=>x.trim()).filter(Boolean));
app.use('/api/integrations', (req,res,next)=>{
  const origin=String(req.get('origin')||'');
  if(origin){
    if(!integrationOrigins.has(origin)) return res.status(403).json({error:'origin_not_allowed'});
    res.set('Access-Control-Allow-Origin',origin);
    res.set('Vary','Origin');
    res.set('Access-Control-Allow-Headers','Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods','POST, GET, OPTIONS');
  }
  if(req.method==='OPTIONS') return res.sendStatus(204);
  next();
});

app.use('/assets', express.static(path.join(__dirname, 'public'), { index: false, maxAge: '1h' }));
app.get('/app.js', (_req, res) => { res.type('application/javascript').set('Cache-Control', 'no-cache').sendFile(path.join(__dirname, 'public', 'app.js')); });
app.get('/styles.css', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'styles.css')));
app.get('/manifest.webmanifest', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest')));
app.get('/sw.js', (_req, res) => { res.type('application/javascript').set('Cache-Control', 'no-cache').sendFile(path.join(__dirname, 'public', 'sw.js')); });
app.get('/health', (_req, res) => res.json({ service: 'whatsapp-control', state, has_qr: Boolean(qrDataUrl), auth_configured: auth.configured(), dispatch_enabled: dispatchEnabled, error: lastError ? 'service_error' : null }));
app.post('/api/integrations/jobs/status', integrationApi.requireIntegration, async (req,res) => {
  let job; try { job=integrationApi.normalizeJob(req.body); } catch(error) { return res.status(400).json({error:String(error.message||'invalid_job')}); }
  try {
    const row=await get('SELECT id,status,approval_status,schedule_status,delivery_status,result_json,finished_at FROM campaigns WHERE source=? AND external_id=?',[job.source,job.externalId]);
    if(!row) return res.status(404).json({error:'job_not_found'});
    let result=null;try{result=row.result_json?JSON.parse(row.result_json):null;}catch{}
    return res.json({id:row.id,status:row.status,approval_status:row.approval_status,schedule_status:row.schedule_status,delivery_status:row.delivery_status,finished_at:row.finished_at||null,result});
  } catch { return res.status(500).json({error:'database_error'}); }
});

app.post('/api/integrations/jobs', integrationApi.requireIntegration, async (req,res) => {
  let job; try { job=integrationApi.normalizeJob(req.body); } catch(error) { return res.status(400).json({error:String(error.message||'invalid_job')}); }
  try {
    const existing=await get('SELECT id,status,approval_status,schedule_status,delivery_status FROM campaigns WHERE source=? AND external_id=?',[job.source,job.externalId]);
    if(existing) return res.json({id:existing.id,duplicate:true,status:existing.status,approval_status:existing.approval_status,schedule_status:existing.schedule_status,delivery_status:existing.delivery_status});
    const hash=contentHash({title:job.title,message:job.message,recipients:[job.recipient]});
    const trustedAuto=process.env.WHATSAPP_CONTROL_TRUSTED_AUTO_APPROVAL==='true' && job.userConfirmed && ['lrm-grant','machine'].includes(req.integrationAuth?.kind);
    const stamp=nowIso(),status=trustedAuto?'approved':'draft',approvalStatus=trustedAuto?'approved':'pending',deliveryStatus=trustedAuto?'queued':'idle';
    const result=await run('INSERT INTO campaigns (title,message,recipients_json,scheduled_at,status,created_at,revision,approval_status,schedule_status,delivery_status,content_hash,approved_at,approved_by,approved_revision,approved_content_hash,approval_snapshot_json,source,external_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',[
      job.title,job.message,JSON.stringify([job.recipient]),job.scheduledAt,status,stamp,1,approvalStatus,'scheduled',deliveryStatus,hash,trustedAuto?stamp:null,trustedAuto?'integration:'+job.source:null,trustedAuto?1:null,trustedAuto?hash:null,trustedAuto?JSON.stringify({title:job.title,message:job.message,recipients:[job.recipient],scheduled_at:job.scheduledAt,revision:1,content_hash:hash}):null,job.source,job.externalId
    ]);
    res.status(201).json({id:result.lastID,duplicate:false,status,approval_status:approvalStatus,schedule_status:'scheduled',delivery_status:deliveryStatus,auto_approved:trustedAuto});
  } catch(error) {
    if(String(error?.message||'').includes('UNIQUE constraint')) {
      const existing=await get('SELECT id,status,approval_status,schedule_status,delivery_status FROM campaigns WHERE source=? AND external_id=?',[job.source,job.externalId]);
      if(existing) return res.json({id:existing.id,duplicate:true,...existing});
    }
    res.status(500).json({error:'database_error'});
  }
});

app.get('/login', (_req, res) => res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Entrar · WhatsApp Control</title><style>body{font:16px system-ui;background:#101820;color:#eaf2f4;max-width:420px;margin:0 auto;padding:18px}form{background:#172630;border:1px solid #29414d;border-radius:14px;padding:18px}label{display:block;margin-top:12px}input,button{font:inherit;width:100%;box-sizing:border-box;padding:11px;border-radius:9px;border:1px solid #44606b;background:#0d171d;color:#fff}button{margin-top:18px;background:#1c8c61;border:0;font-weight:700}.note{color:#aac0c7;font-size:13px}</style><h1>WhatsApp Control</h1><p class="note">Acesso privado da central.</p><form id="login"><label>Usuário<input name="username" autocomplete="username" required></label><label>Senha<input name="password" type="password" autocomplete="current-password" required></label><button>Entrar</button><p id="error" class="note"></p></form><script>document.querySelector('#login').onsubmit=async(e)=>{e.preventDefault();const d=new FormData(e.target);const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:d.get('username'),password:d.get('password')})});if(r.ok){location.href='/'}else{const j=await r.json();document.querySelector('#error').textContent=j.error==='auth_not_configured'?'Autenticação ainda não foi configurada no servidor.':'Usuário ou senha inválidos.'}};</script>`));
app.post('/login', auth.login);
app.get('/api/auth/status', auth.authStatus);
app.get('/', (req, res, next) => {
  if (!auth.getSession(req)) return res.redirect('/login');
  next();
});
app.use(auth.requireAuth);
app.post('/logout', auth.requireAuth, auth.requireCsrfOrSameOrigin, auth.logout);
app.get('/api/status', (_req, res) => res.json({ service: 'whatsapp-control', state, connected: state === 'ready', authenticated: state === 'authenticated' || state === 'ready', has_qr: Boolean(qrDataUrl), dispatch_enabled: dispatchEnabled, updated_at: nowIso(), error: lastError ? 'service_error' : null }));
app.get('/api/accounts', async (_req, res) => {
  try { res.json((await all('SELECT slug,display_name,role,phone_masked,status,enabled,dispatch_enabled,last_error,created_at,updated_at FROM whatsapp_accounts ORDER BY id')).map(publicAccount)); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/accounts', auth.requireCsrf, async (req, res) => {
  try {
    const slug = normalizeSlug(req.body.slug);
    const displayName = String(req.body.display_name || '').trim().slice(0, 120);
    const role = String(req.body.role || 'additional').trim().slice(0, 40) || 'additional';
    if (!displayName) return res.status(400).json({ error: 'display_name_required' });
    const stamp = nowIso();
    const result = await run('INSERT INTO whatsapp_accounts (slug,display_name,role,session_path,status,enabled,dispatch_enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', [slug, displayName, role, sessionPathFor(slug), 'not_configured', 0, 0, stamp, stamp]);
    res.status(201).json({ id: result.lastID, slug, status: 'not_configured', enabled: false, dispatch_enabled: false, next_step: 'provision_and_scan_qr' });
  } catch (error) { res.status(error.message === 'invalid_account_slug' ? 400 : 409).json({ error: error.message === 'invalid_account_slug' ? error.message : 'account_already_exists' }); }
});
app.get('/api/memory', async (req, res) => {
  const account = String(req.query.account || 'monitoramento').trim();
  const code = String(req.query.client_code || '').trim();
  if (!code) return res.status(400).json({ error: 'client_code_required' });
  try {
    const row = await get('SELECT account_slug,client_code,client_name,phone,notes,preferences_json,updated_at FROM client_memories WHERE account_slug=? AND client_code=?', [account, code]);
    if (!row) return res.status(404).json({ error: 'memory_not_found' });
    let preferences = {}; try { preferences = JSON.parse(row.preferences_json || '{}'); } catch {}
    const result = { ...row, preferences }; delete result.preferences_json;
    res.json(result);
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.put('/api/memory/:clientCode', auth.requireCsrf, async (req, res) => {
  const account = String(req.body.account || 'monitoramento').trim().slice(0, 40);
  const code = String(req.params.clientCode || '').trim().slice(0, 32);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) return res.status(400).json({ error: 'invalid_client_code' });
  const stamp = nowIso();
  const preferences = req.body.preferences && typeof req.body.preferences === 'object' ? req.body.preferences : {};
  try {
    await run('INSERT INTO client_memories (account_slug,client_code,client_name,phone,notes,preferences_json,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(account_slug,client_code) DO UPDATE SET client_name=excluded.client_name,phone=excluded.phone,notes=excluded.notes,preferences_json=excluded.preferences_json,updated_at=excluded.updated_at', [account, code, String(req.body.client_name || '').trim().slice(0, 120), String(req.body.phone || '').replace(/\D/g, '').slice(0, 15), String(req.body.notes || '').trim().slice(0, 2000), JSON.stringify(preferences), stamp]);
    res.json({ account, client_code: code, updated_at: stamp });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/memories', async (req, res) => {
  const account = String(req.query.account || 'central').trim().slice(0, 40);
  try { res.json(await all('SELECT account_slug,client_code,client_name,phone,notes,preferences_json,updated_at FROM client_memories WHERE account_slug=? ORDER BY updated_at DESC LIMIT 100', [account])); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/rules', async (req, res) => {
  const account = String(req.query.account || '').trim();
  try { res.json(await all(`SELECT id,name,pattern,action,account_slug,template,enabled,created_at,updated_at FROM response_rules ${account ? 'WHERE account_slug=?' : ''} ORDER BY id DESC`, account ? [account] : [])); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/rules', auth.requireCsrf, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  const pattern = String(req.body.pattern || '').trim().slice(0, 120);
  const action = String(req.body.action || 'pending').trim().slice(0, 32);
  const account = String(req.body.account || 'monitoramento').trim().slice(0, 40);
  const template = String(req.body.template || '').trim().slice(0, 4000);
  if (!name || !pattern || !template) return res.status(400).json({ error: 'rule_fields_required' });
  try { const result = await run('INSERT INTO response_rules (name,pattern,action,account_slug,template,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)', [name, pattern, action, account, template, req.body.enabled === false ? 0 : 1, nowIso(), nowIso()]); res.status(201).json({ id: result.lastID }); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/rules/:id/toggle', auth.requireCsrf, async (req, res) => {
  try { const result = await run('UPDATE response_rules SET enabled=CASE enabled WHEN 1 THEN 0 ELSE 1 END,updated_at=? WHERE id=?', [nowIso(), req.params.id]); if (!result.changes) return res.status(404).json({ error: 'rule_not_found' }); res.json({ ok: true }); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/agents/config', async (_req, res) => { try { res.json(await all('SELECT name,account_slug,template,training_notes,enabled,updated_at FROM agent_configs ORDER BY name')); } catch { res.status(500).json({ error: 'database_error' }); } });
app.put('/api/agents/config/:name', auth.requireCsrf, async (req, res) => {
  const name = String(req.params.name || '').trim().slice(0, 80);
  const account = String(req.body.account || 'monitoramento').trim().slice(0, 40);
  const template = String(req.body.template || '').trim().slice(0, 4000);
  const trainingNotes = String(req.body.training_notes || '').trim().slice(0, 4000);
  if (!name || !template) return res.status(400).json({ error: 'agent_fields_required' });
  try { await run('INSERT INTO agent_configs (name,account_slug,template,training_notes,enabled,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET account_slug=excluded.account_slug,template=excluded.template,training_notes=excluded.training_notes,enabled=excluded.enabled,updated_at=excluded.updated_at', [name, account, template, trainingNotes, req.body.enabled === false ? 0 : 1, nowIso()]); res.json({ ok: true }); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/agents/runs', async (_req, res) => {
  try { res.json(await all('SELECT id,agent_name,account_slug,event_key,status,created_at,completed_at,decision_json FROM agent_runs ORDER BY id DESC LIMIT 30')); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/agents/preview', auth.requireCsrf, async (req, res) => {
  try {
    const event = normalizeMoniEvent(req.body.event || req.body);
    const account = String(req.body.account || 'monitoramento').trim().slice(0, 40);
    const rules = Array.isArray(req.body.rules) ? req.body.rules : await all('SELECT pattern,action,template FROM response_rules WHERE account_slug=? AND enabled=1 ORDER BY id', [account]);
    const classification = classifyEvent(event, rules);
    const memory = await get('SELECT client_name,phone,notes,preferences_json FROM client_memories WHERE account_slug=? AND client_code=?', [account, event.clientCode]);
    const agent = await get('SELECT template FROM agent_configs WHERE name=? AND account_slug=? AND enabled=1', ['moni-event-agent', account]);
    const matchedTemplate = classification.rule?.template || agent?.template || 'Boa noite, {{CLIENTE}}. Estamos em acompanhamento do evento {{OCORRENCIA}}. Código {{CODIGO}}.';
    const plan = buildAgentPlan({ event, client: { ...(memory || {}), accountSlug: account }, classification, template: req.body.template || matchedTemplate });
    const stamp = nowIso();
    await run('INSERT INTO agent_runs (agent_name,account_slug,event_key,input_json,decision_json,status,created_at,completed_at) VALUES (?,?,?,?,?,?,?,?)', ['moni-event-agent', plan.accountSlug, `${event.clientCode}:${event.timestamp}`, JSON.stringify(event), JSON.stringify(plan), 'preview', stamp, stamp]);
    res.json(plan);
  } catch (error) { res.status(400).json({ error: error.message || 'invalid_event' }); }
});
app.get('/api/moni/events', (_req, res) => res.json({ integration: 'planned', events: [], message: 'MONI adapter preparado; aguardando a fonte autorizada de ocorrências.' }));
app.get('/api/conversations', async (_req, res) => {
  try {
    const rows = await all('SELECT id,account_slug,client_code,recipient,title,initial_message,scheduled_at,status,approval_status,paused_reason,created_at,approved_at,started_at,updated_at FROM conversations ORDER BY datetime(updated_at) DESC LIMIT 50');
    res.json(rows.map((row) => ({ ...row, recipient: `${row.recipient.slice(0, 3)}***` })));
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/conversations', auth.requireCsrf, async (req, res) => {
  const account = String(req.body.account || 'central').trim().slice(0, 40);
  const clientCode = String(req.body.client_code || '').trim().slice(0, 32);
  const recipient = String(req.body.recipient || '').replace(/\D/g, '').slice(0, 15);
  const title = String(req.body.title || '').trim().slice(0, 120);
  const initialMessage = String(req.body.initial_message || '').trim().slice(0, 4000);
  const scheduledAt = new Date(req.body.scheduled_at || '');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(clientCode) || !validRecipient(recipient) || !title || !initialMessage || Number.isNaN(scheduledAt.getTime())) return res.status(400).json({ error: 'invalid_conversation', detail: 'Informe código, telefone autorizado, título, mensagem e horário.' });
  const stamp = nowIso();
  try {
    const result = await run('INSERT INTO conversations (account_slug,client_code,recipient,title,initial_message,scheduled_at,status,approval_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)', [account, clientCode, recipient, title, initialMessage, scheduledAt.toISOString(), 'draft', 'pending', stamp, stamp]);
    res.status(201).json({ id: result.lastID, status: 'draft', approval_status: 'pending', dispatch_enabled: false });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/conversations/:id/approve', auth.requireCsrf, async (req, res) => {
  try {
    const stamp = nowIso();
    const result = await run("UPDATE conversations SET status='approved',approval_status='approved',approved_at=?,updated_at=? WHERE id=? AND status='draft' AND approval_status='pending'", [stamp, stamp, req.params.id]);
    if (!result.changes) return res.status(409).json({ error: 'conversation_not_approvable' });
    res.json({ id: Number(req.params.id), status: 'approved', dispatch_enabled: false });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/conversations/:id/pause', auth.requireCsrf, async (req, res) => {
  try {
    const reason = String(req.body.reason || 'paused_by_operator').trim().slice(0, 160);
    const result = await run("UPDATE conversations SET status='paused',paused_reason=?,updated_at=? WHERE id=? AND status NOT IN ('closed','cancelled')", [reason, nowIso(), req.params.id]);
    if (!result.changes) return res.status(404).json({ error: 'conversation_not_found' });
    res.json({ id: Number(req.params.id), status: 'paused', reason });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/conversations/:id/resume', auth.requireCsrf, async (req, res) => {
  try {
    const result = await run("UPDATE conversations SET status='awaiting_response',paused_reason=NULL,updated_at=? WHERE id=? AND status='paused'", [nowIso(), req.params.id]);
    if (!result.changes) return res.status(409).json({ error: 'conversation_not_resumable' });
    res.json({ id: Number(req.params.id), status: 'awaiting_response' });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/conversations/:id/inbound', auth.requireCsrf, async (req, res) => {
  const message = String(req.body.message || '').trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: 'message_required' });
  try {
    const conversation = await get('SELECT * FROM conversations WHERE id=?', [req.params.id]);
    if (!conversation) return res.status(404).json({ error: 'conversation_not_found' });
    if (['paused', 'closed', 'cancelled'].includes(conversation.status)) return res.status(409).json({ error: 'conversation_not_active', status: conversation.status });
    const rules = await all('SELECT pattern,action,template FROM response_rules WHERE account_slug=? AND enabled=1 ORDER BY id', [conversation.account_slug]);
    const agent = await get('SELECT template FROM agent_configs WHERE name=? AND account_slug=? AND enabled=1', ['moni-event-agent', conversation.account_slug]);
    const client = await get('SELECT client_name,phone FROM client_memories WHERE account_slug=? AND client_code=?', [conversation.account_slug, conversation.client_code]);
    const classification = classifyInbound(message, rules);
    const decision = buildConversationDecision({ message, classification, template: classification.rule?.template || agent?.template, client: client || {}, dispatchEnabled });
    const nextStatus = decision.status === 'closed' ? 'closed' : decision.status === 'needs_human' ? 'paused' : 'awaiting_response';
    const stamp = nowIso();
    await run('INSERT INTO conversation_messages (conversation_id,direction,body,decision_json,created_at) VALUES (?,?,?,?,?)', [conversation.id, 'inbound', message, JSON.stringify(decision), stamp]);
    await run('UPDATE conversations SET status=?,paused_reason=?,updated_at=? WHERE id=?', [nextStatus, decision.status === 'needs_human' ? decision.reason : null, stamp, conversation.id]);
    res.json({ conversation_id: conversation.id, status: nextStatus, decision });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/conversations/:id/messages', async (req, res) => {
  try { res.json(await all('SELECT id,direction,body,decision_json,created_at FROM conversation_messages WHERE conversation_id=? ORDER BY id', [req.params.id])); } catch { res.status(500).json({ error: 'database_error' }); }
});
app.get('/api/campaigns', async (_req, res) => { try { const rows = await all('SELECT * FROM campaigns ORDER BY datetime(created_at) DESC LIMIT 50'); res.json(rows.map((row) => ({ ...row, recipients: JSON.parse(row.recipients_json).map((number) => `${number.slice(0, 3)}***`) }))); } catch { res.status(500).json({ error: 'database_error' }); } });

app.post('/api/campaigns', auth.requireCsrf, async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  const message = String(req.body.message || '').trim().slice(0, 4000);
  const recipients = Array.isArray(req.body.recipients) ? [...new Set(req.body.recipients.map(String).map((v) => v.trim()))] : [];
  const scheduledAt = new Date(req.body.scheduled_at || '');
  if (!title || !message || !recipients.length || recipients.length > 20 || recipients.some((number) => !validRecipient(number))) return res.status(400).json({ error: 'invalid_campaign', detail: 'Use 1-20 números em formato internacional, somente contatos autorizados.' });
  if (Number.isNaN(scheduledAt.getTime())) return res.status(400).json({ error: 'invalid_schedule' });
  const hash = contentHash({ title, message, recipients });
  try { const result = await run('INSERT INTO campaigns (title,message,recipients_json,scheduled_at,status,created_at,revision,approval_status,schedule_status,delivery_status,content_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [title, message, JSON.stringify(recipients), scheduledAt.toISOString(), 'draft', nowIso(), 1, 'pending', 'scheduled', 'idle', hash]); res.status(201).json({ id: result.lastID, status: 'draft', approval_status: 'pending', schedule_status: 'scheduled' }); } catch { res.status(500).json({ error: 'database_error' }); }
});

app.post('/api/campaigns/:id/approve', auth.requireCsrf, async (req, res) => {
  try {
    const campaign = await get('SELECT * FROM campaigns WHERE id=?', [req.params.id]);
    if (!campaign || campaign.approval_status !== 'pending' || campaign.status === 'cancelled') return res.status(409).json({ error: 'not_approvable' });
    const snapshot = { title: campaign.title, message: campaign.message, recipients: JSON.parse(campaign.recipients_json), scheduled_at: campaign.scheduled_at, revision: campaign.revision, content_hash: campaign.content_hash };
    const stamp = nowIso();
    const result = await run("UPDATE campaigns SET status='approved', approval_status='approved', delivery_status='queued', approved_at=?, approved_by=?, approved_revision=?, approved_content_hash=?, approval_snapshot_json=? WHERE id=? AND approval_status='pending'", [stamp, req.auth.username, campaign.revision, campaign.content_hash, JSON.stringify(snapshot), campaign.id]);
    if (!result.changes) return res.status(409).json({ error: 'approval_conflict' });
    res.json({ id: Number(req.params.id), status: 'approved', approval_status: 'approved', approved_revision: campaign.revision });
  } catch { res.status(500).json({ error: 'database_error' }); }
});
app.post('/api/campaigns/:id/cancel', auth.requireCsrf, async (req, res) => { try { const stamp = nowIso(); const result = await run("UPDATE campaigns SET status='cancelled', approval_status='revoked', schedule_status='cancelled', delivery_status='idle', finished_at=?, cancelled_at=? WHERE id=? AND status IN ('draft','approved')", [stamp, stamp, req.params.id]); if (!result.changes) return res.status(409).json({ error: 'not_cancellable' }); res.json({ id: Number(req.params.id), status: 'cancelled' }); } catch { res.status(500).json({ error: 'database_error' }); } });

async function dispatchDueCampaign() {
  if (!dispatchEnabled || dispatching || state !== 'ready') return;
  const campaign = await get("SELECT * FROM campaigns WHERE status='approved' AND approval_status='approved' AND schedule_status='scheduled' AND delivery_status='queued' AND approved_revision=revision AND datetime(scheduled_at) <= datetime('now') ORDER BY datetime(scheduled_at) LIMIT 1");
  if (!campaign) return;
  dispatching = true;
  await run("UPDATE campaigns SET status='sending', delivery_status='sending', started_at=? WHERE id=? AND delivery_status='queued'", [nowIso(), campaign.id]);
  const results = [];
  for (const number of JSON.parse(campaign.recipients_json)) {
    if (!validRecipient(number)) { results.push({ number: 'invalid', status: 'rejected' }); continue; }
    try { await client.sendMessage(`${number}@c.us`, campaign.message); results.push({ number: `${number.slice(0, 3)}***`, status: 'accepted' }); } catch { results.push({ number: `${number.slice(0, 3)}***`, status: 'error' }); }
    await new Promise((resolve) => setTimeout(resolve, 12000));
  }
  await run("UPDATE campaigns SET status='finished', delivery_status='completed', finished_at=?, result_json=? WHERE id=?", [nowIso(), JSON.stringify(results), campaign.id]);
  dispatching = false;
}
setInterval(() => dispatchDueCampaign().catch((error) => { dispatching = false; lastError = String(error); }), 15000);

app.get('/manage', (req, res) => {
  if (!req.auth) return res.redirect('/login');
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gestão · WhatsApp Control</title><style>body{font:16px system-ui;background:#101820;color:#eaf2f4;max-width:820px;margin:0 auto;padding:18px}section,article,form{background:#172630;border:1px solid #29414d;border-radius:12px;padding:16px;margin:12px 0}input,textarea,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #44606b;background:#0d171d;color:#fff;margin-top:8px}button{background:#1c8c61;border:0;font-weight:700}.muted{color:#aac0c7}.top{display:flex;justify-content:space-between;gap:12px;align-items:center}.account{border-left:4px solid #2da96f;padding-left:12px}.warn{color:#ffd17a}a{color:#8ee6b2}</style><div class="top"><h1>Gestão operacional</h1><a href="/">Voltar ao painel</a></div><p class="muted">Contas, memória e agentes em modo controlado. O disparo permanece desativado.</p><section><h2>Contas WhatsApp</h2><div id="accounts">Carregando…</div><form id="account-form"><b>Adicionar conta</b><input name="slug" placeholder="ex.: monitoramento-2" pattern="[a-z0-9-]+" required><input name="display_name" placeholder="Nome visível" required><input name="role" value="additional" placeholder="Papel"><button>Registrar conta isolada</button></form></section><section><h2>Memória do cliente</h2><form id="memory-form"><input name="client_code" placeholder="Código MONI" required><input name="client_name" placeholder="Nome do cliente"><input name="phone" placeholder="Celular autorizado"><textarea name="notes" rows="4" placeholder="Preferências e contexto operacional"></textarea><button>Salvar memória</button></form><p id="memory-result" class="muted"></p></section><section><h2>Prévia do agente MONI</h2><form id="agent-form"><input name="clientCode" placeholder="Código MONI" required><input name="occurrence" value="401 - DESARMADO" placeholder="Ocorrência"><input name="complement" placeholder="Complemento"><textarea name="template" rows="3">Boa noite, {{CLIENTE}}. Estamos em acompanhamento do evento {{OCORRENCIA}}. Código {{CODIGO}}.</textarea><button>Gerar prévia</button></form><pre id="agent-result" class="muted"></pre></section><script>let csrf='';const esc=v=>String(v??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));async function boot(){const a=await fetch('/api/auth/status');const aj=await a.json();csrf=aj.csrf_token||'';loadAccounts()}async function loadAccounts(){const r=await fetch('/api/accounts');const rows=await r.json();document.querySelector('#accounts').innerHTML=rows.map(x=>'<article class="account"><b>'+esc(x.display_name)+'</b><br><span class="muted">'+esc(x.slug)+' · '+esc(x.role)+' · '+esc(x.status)+'</span><br><span class="'+(x.enabled?'':'warn')+'">'+(x.enabled?'habilitada':'não provisionada')+' · disparo '+(x.dispatch_enabled?'habilitado':'desativado')+'</span></article>').join('')}</script><script>document.querySelector('#account-form').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target);const r=await fetch('/api/accounts',{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify({slug:d.get('slug'),display_name:d.get('display_name'),role:d.get('role')})});document.querySelector('#memory-result').textContent=r.ok?'Conta registrada; ainda falta provisionar e parear o QR.':'Não foi possível registrar a conta.';if(r.ok){e.target.reset();loadAccounts()}};document.querySelector('#memory-form').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target);const code=d.get('client_code');const r=await fetch('/api/memory/'+encodeURIComponent(code),{method:'PUT',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify({client_name:d.get('client_name'),phone:d.get('phone'),notes:d.get('notes')})});document.querySelector('#memory-result').textContent=r.ok?'Memória salva.':'Não foi possível salvar a memória.'};document.querySelector('#agent-form').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target);const r=await fetch('/api/agents/preview',{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrf},body:JSON.stringify({event:{clientCode:d.get('clientCode'),occurrence:d.get('occurrence'),complement:d.get('complement')},template:d.get('template')})});document.querySelector('#agent-result').textContent=JSON.stringify(await r.json(),null,2)};boot()</script>`);
});

app.get('/', (req, res) => {
  if (!req.auth) return res.redirect('/login');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/legacy', async (req, res) => {
  if (!req.auth) return res.redirect('/login');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  let rows = []; try { rows = await all('SELECT * FROM campaigns ORDER BY datetime(created_at) DESC LIMIT 20'); } catch {}
  const cards = rows.map((row) => `<article><b>${esc(row.title)}</b><span>${esc(row.approval_status || row.status)} · ${esc(row.schedule_status || 'legacy')} · ${esc(row.delivery_status || 'legacy')} · ${esc(row.scheduled_at)}</span><small>${esc(row.message.slice(0, 140))}</small>${row.approval_status === 'pending' || row.status === 'draft' ? `<button onclick="approve(${row.id})">Aprovar</button><button onclick="cancelCampaign(${row.id})" style="background:#71434b">Cancelar</button>` : ''}</article>`).join('') || '<p>Nenhum disparo criado.</p>';
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#101820"><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/assets/icon.svg"><title>WhatsApp Control</title><style>body{font:16px system-ui;background:#101820;color:#eaf2f4;max-width:760px;margin:0 auto;padding:18px}h1{font-size:25px}.pill{color:#8ee6b2}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.metric{background:#172630;border:1px solid #29414d;border-radius:14px;padding:14px}.metric strong{display:block;font-size:20px;margin-top:4px}.ok{color:#8ee6b2}.warn{color:#ffd17a}.bad{color:#ff9b9b}form,article{background:#172630;border:1px solid #29414d;border-radius:14px;padding:14px;margin:12px 0}label{display:block;margin-top:10px}input,textarea,button{font:inherit;width:100%;box-sizing:border-box;padding:11px;border-radius:9px;border:1px solid #44606b;background:#0d171d;color:#fff}button{margin-top:14px;background:#1c8c61;border:0;font-weight:700}small,span{display:block;color:#aac0c7;margin-top:6px}.note{font-size:13px;color:#c9d7da}.topbar{display:flex;justify-content:space-between;gap:10px;align-items:center}.secondary{background:#35505d}.empty{border:1px dashed #44606b;border-radius:14px;padding:16px;color:#aac0c7}</style><div class="topbar"><h1>WhatsApp Control</h1><button class="secondary" id="logout">Sair</button></div><p id="connector" class="pill">Consultando conector…</p><div class="grid"><div class="metric">WhatsApp<strong id="wa-state">—</strong></div><div class="metric">Atualização<strong id="updated">—</strong></div><div class="metric">Eventos MONI<strong id="moni-count">0</strong></div><div class="metric">Fila de envio<strong id="dispatch">desativada</strong></div></div><section><h2>Eventos pendentes</h2><div id="moni" class="empty">A integração MONI ainda não está conectada. Nenhum evento foi inventado.</div></section><section><h2>Campanhas piloto</h2><p class="note">O envio pelo novo painel permanece desativado até a validação completa da segurança e do adapter.</p><form id="campaign"><label>Título<input name="title" maxlength="120" required placeholder="Ex.: Aviso de manutenção"></label><label>Mensagem<textarea name="message" maxlength="4000" rows="5" required placeholder="Digite a mensagem..."></textarea></label><label>Números autorizados, separados por vírgula<input name="recipients" required placeholder="5511999999999,5521999999999"></label><label>Agendar para <input name="scheduled_at" type="datetime-local" required></label><button>Criar rascunho</button></form><div id="campaigns">Carregando campanhas…</div></section><script>let csrfToken=null;const esc=(v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));async function load(){const [s,m,c]=await Promise.all([fetch('/api/status'),fetch('/api/moni/events'),fetch('/api/campaigns')]);const status=await s.json();const moni=await m.json();const campaigns=await c.json();document.querySelector('#wa-state').textContent=status.state;document.querySelector('#wa-state').className=status.connected?'ok':'warn';document.querySelector('#connector').textContent='WhatsApp: '+status.state+(status.error?' · '+status.error:'');document.querySelector('#updated').textContent=new Date(status.updated_at).toLocaleTimeString();document.querySelector('#moni-count').textContent=moni.events.length;document.querySelector('#dispatch').textContent=status.dispatch_enabled?'habilitada':'desativada';document.querySelector('#moni').textContent=moni.events.length?('Eventos pendentes: '+moni.events.length):moni.message;document.querySelector('#campaigns').innerHTML=campaigns.map(row=>'<article><b>'+esc(row.title)+'</b><span>'+esc(row.approval_status||row.status)+' · '+esc(row.schedule_status||'legacy')+' · '+esc(row.delivery_status||'legacy')+'</span><small>'+esc(row.message.slice(0,140))+'</small></article>').join('')||'<div class="empty">Nenhuma campanha cadastrada.</div>'}fetch('/api/auth/status').then(r=>r.json()).then(j=>{csrfToken=j.csrf_token;load();setInterval(load,15000)});document.querySelector('#campaign').onsubmit=async(e)=>{e.preventDefault();const d=new FormData(e.target);const r=await fetch('/api/campaigns',{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify({title:d.get('title'),message:d.get('message'),recipients:d.get('recipients').split(',').map(x=>x.trim()),scheduled_at:new Date(d.get('scheduled_at')).toISOString()})});if(r.ok){e.target.reset();load()}else{const j=await r.json();alert(j.detail||j.error)}};document.querySelector('#logout').onclick=async()=>{await fetch('/logout',{method:'POST'});location.href='/login'};if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');</script>`);
});

app.listen(port, '0.0.0.0', () => console.log(`whatsapp-control listening on ${port}`));
client.initialize().catch((error) => { state = 'startup_error'; lastError = String(error); console.error(error); });
