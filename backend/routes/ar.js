// AR / AP: collect the retainage the GC holds back. Owner, Builder and the AR / AP role only (pane ar.main).
// Nothing is ever deleted: a request or a payment that was entered wrongly is voided (kept, struck through), and a task is marked done.
const express = require('express');
const pool = require('../config/db');
const { requireAuth, requirePerm, blockUntilPasswordChanged } = require('../lib/auth');
const handoff = require('../lib/handoff');
const gcLib = require('../lib/gcs');
const ret = require('../lib/retainage');
const { audit } = require('../lib/audit');
const router = express.Router();
router.use(requireAuth, blockUntilPasswordChanged);
const R = requirePerm('ar.main', 'read'), W = requirePerm('ar.main', 'write');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { console.error('[ar]', e); res.status(500).json({ error: 'server_error' }); });
const today = () => new Date().toISOString().slice(0, 10);
const dOk = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z'));
const str = (s, n) => String(s == null ? '' : s).trim().slice(0, n);
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

async function loadItems(){
  const [r] = await pool.query('SELECT project_id, data FROM ar_items');
  const out = {}; r.forEach(x => { try{ out[x.project_id] = JSON.parse(x.data); }catch(e){ out[x.project_id] = {}; } });
  return out;
}
async function loadContracts(){
  const [r] = await pool.query('SELECT project_id, retention_pct FROM est_contracts WHERE retention_pct IS NOT NULL').catch(() => [[]]);
  const out = {}; r.forEach(x => { out[String(x.project_id)] = Number(x.retention_pct); }); return out;
}
async function saveItem(pid, it){
  const now = Date.now();
  await pool.query('INSERT INTO ar_items (project_id, data, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)', [String(pid), JSON.stringify(it), now]);
}
async function all(){
  const { board } = await handoff.readBoard(), items = await loadItems(), contracts = await loadContracts();
  return { board, items, contracts, rows: ret.projectRows(board, contracts, items, today()) };
}
// The person to chase: the customer's CRM contact, and the company's Retainage Follow-Up contact from Core Contacts.
async function contactsFor(board, customer){
  let gc = null; try{ gc = gcLib.match(await gcLib.list(true), customer); }catch(e){}
  const ct = (((board || {}).settings || {}).contacts || {}).retainage || {};
  return { customer: gc ? { id: gc.id, name: gc.name, contact: gc.contact, phone: gc.phone, email: gc.email, notes: gc.notes } : null, us: { name: ct.name || '', email: ct.email || '' } };
}

router.get('/overview', R, wrap(async (req, res) => {
  const { rows } = await all(); const o = ret.overview(rows, today());
  res.json(Object.assign(o, { rows }));
}));
router.get('/project/:id', R, wrap(async (req, res) => {
  const { board, items, rows } = await all(), row = rows.find(r => r.id === String(req.params.id));
  if(!row) return res.status(404).json({ error: 'not_found' });
  const it = items[row.id] || {};
  res.json({ row, item: { requests: it.requests || [], receipts: it.receipts || [], notes: it.notes || '', lienWaiver: it.lienWaiver || '', nextFollowUp: it.nextFollowUp || '' }, contacts: await contactsFor(board, row.customer) });
}));
async function mutate(req, res, fn){
  const pid = String(req.params.id), { rows, items } = await all(), row = rows.find(r => r.id === pid);
  if(!row) return res.status(404).json({ error: 'not_found' });
  const it = Object.assign({ requests: [], receipts: [], notes: '', lienWaiver: '', nextFollowUp: '' }, items[pid] || {});
  const out = await fn(it, row); if(out && out.error) return res.status(400).json(out);
  await saveItem(pid, it);
  res.json({ ok: true });
}
router.post('/project/:id/request', W, wrap((req, res) => mutate(req, res, async (it, row) => {
  const b = req.body || {}, date = dOk(b.date) ? b.date : today();
  it.requests.push({ id: rid(), date, method: ['call', 'email', 'letter', 'portal', 'other'].includes(b.method) ? b.method : 'other', note: str(b.note, 600), by: req.user.name });
  if(dOk(b.nextFollowUp)) it.nextFollowUp = b.nextFollowUp; else it.nextFollowUp = '';
  await audit(req.user, 'ar.request', 'project', row.id, { date }, req.ip);
})));
router.post('/project/:id/receive', W, wrap((req, res) => mutate(req, res, async (it, row) => {
  const b = req.body || {}, amt = Number(b.amount);
  if(!(amt > 0) || amt > 1e9) return { error: 'bad_amount' };
  const date = dOk(b.date) ? b.date : today();
  it.receipts.push({ id: rid(), date, amount: Math.round(amt * 100) / 100, note: str(b.note, 300), by: req.user.name });
  await audit(req.user, 'ar.receive', 'project', row.id, { date, amount: amt }, req.ip);
})));
router.post('/project/:id/void', W, wrap((req, res) => mutate(req, res, async (it, row) => {
  const b = req.body || {}, list = b.kind === 'receipt' ? it.receipts : it.requests, x = list.find(y => y.id === String(b.id));
  if(!x) return { error: 'not_found' }; x.void = true; x.voidBy = req.user.name; x.voidAt = Date.now();
  await audit(req.user, 'ar.void', 'project', row.id, { kind: b.kind, id: b.id }, req.ip);
})));
router.put('/project/:id/notes', W, wrap((req, res) => mutate(req, res, async (it, row) => {
  const b = req.body || {}; it.notes = str(b.notes, 4000); it.lienWaiver = str(b.lienWaiver, 200); it.nextFollowUp = dOk(b.nextFollowUp) ? b.nextFollowUp : '';
  await audit(req.user, 'ar.notes', 'project', row.id, {}, req.ip);
})));

// Customers / GCs: what each owes, with the CRM contact.
router.get('/customers', R, wrap(async (req, res) => {
  const { board, rows } = await all(); let gcs = []; try{ gcs = await gcLib.list(true); }catch(e){}
  const by = new Map();
  rows.forEach(r => { const g = gcLib.match(gcs, r.customer), key = g ? 'g' + g.id : 'n' + (r.customer || '—'); const o = by.get(key) || { name: g ? g.name : (r.customer || 'No customer'), gc: g ? { contact: g.contact, phone: g.phone, email: g.email, notes: g.notes } : null, owed: 0, held: 0, projects: 0, overdue: 0 };
    o.owed += r.owed; o.held += r.held; o.projects++; if(r.overdue) o.overdue++; by.set(key, o); });
  const ct = (((board || {}).settings || {}).contacts || {}).retainage || {};
  res.json({ us: { name: ct.name || '', email: ct.email || '' }, customers: [...by.values()].sort((a, b) => b.owed - a.owed) });
}));

// Tasks: the person's own to-dos. (The reminders that come from the numbers - follow-ups due, overdue retainage - are worked out live on the Dashboard and Calendar.)
router.get('/tasks', R, wrap(async (req, res) => {
  const [t] = await pool.query('SELECT * FROM ar_tasks ORDER BY done_at IS NOT NULL, due IS NULL, due, id DESC LIMIT 400');
  const { rows } = await all();
  const auto = rows.filter(r => r.closed && r.owed > 0.5 && (r.followDue || r.stage === 'ready')).map(r => ({ auto: true, projectId: r.id, title: r.stage === 'ready' ? 'Send the first retainage request: ' + r.name : 'Follow up on retainage: ' + r.name, due: r.stage === 'ready' ? r.expected : r.nextFollow, owed: r.owed }));
  res.json({ tasks: t.map(x => ({ id: Number(x.id), title: x.title, projectId: x.project_id || '', due: x.due || '', done: !!x.done_at, doneAt: x.done_at ? Number(x.done_at) : null, by: x.created_by_name })), auto });
}));
router.post('/tasks', W, wrap(async (req, res) => {
  const b = req.body || {}, title = str(b.title, 300); if(!title) return res.status(400).json({ error: 'title_required' });
  const [r] = await pool.query('INSERT INTO ar_tasks (title, project_id, due, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?)', [title, str(b.projectId, 64) || null, dOk(b.due) ? b.due : null, req.user.id, req.user.name, Date.now()]);
  res.json({ ok: true, id: Number(r.insertId) });
}));
router.post('/tasks/:id/done', W, wrap(async (req, res) => {
  await pool.query('UPDATE ar_tasks SET done_at = ? WHERE id = ?', [req.body && req.body.undo ? null : Date.now(), Number(req.params.id) || 0]); res.json({ ok: true });
}));

// Calendar: everything dated in one month.
router.get('/calendar', R, wrap(async (req, res) => {
  const m = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : today().slice(0, 7);
  const { items, rows } = await all(), days = {}, add = (d, e) => { if(d && String(d).slice(0, 7) === m) (days[d] = days[d] || []).push(e); };
  rows.forEach(r => {
    if(r.owed > 0.5 && r.expected) add(r.expected, { kind: 'expected', text: 'Retainage due: ' + r.name, owed: r.owed, projectId: r.id });
    if(r.closed && r.owed > 0.5 && r.nextFollow) add(r.nextFollow, { kind: 'follow', text: 'Follow up: ' + r.name, owed: r.owed, projectId: r.id });
    const it = items[r.id] || {};
    (it.requests || []).filter(x => !x.void).forEach(x => add(x.date, { kind: 'request', text: 'Requested: ' + r.name, projectId: r.id }));
    (it.receipts || []).filter(x => !x.void).forEach(x => add(x.date, { kind: 'received', text: 'Received ' + Math.round(x.amount).toLocaleString('en-US') + ': ' + r.name, amount: x.amount, projectId: r.id }));
  });
  const [t] = await pool.query('SELECT id, title, due, done_at FROM ar_tasks WHERE due LIKE ?', [m + '%']);
  t.forEach(x => add(x.due, { kind: 'task', text: x.title, done: !!x.done_at, id: Number(x.id) }));
  res.json({ month: m, days });
}));
module.exports = router;
