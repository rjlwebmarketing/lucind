// Estimator: bids, each estimator's monthly quota, and the read-only views the estimator needs of the PM board
// (active jobs for the map/calendar, crew & subs). Nothing is ever deleted: a bid is archived, and every change is kept with the person who made it.
const express = require('express');
const pool = require('../config/db');
const { requireAuth, requirePerm, blockUntilPasswordChanged } = require('../lib/auth');
const { audit } = require('../lib/audit');
const handoff = require('../lib/handoff');
const codes = require('../lib/codes');
const tasksLib = require('../lib/tasks');
const { notify } = require('../lib/notify');
const estAi = require('../lib/estimatorAi');
const aiLearn = require('../lib/ailearn');
const gcLib = require('../lib/gcs');

const router = express.Router();
router.use(requireAuth, blockUntilPasswordChanged);
const R = requirePerm('estimator.estimates', 'read'), W = requirePerm('estimator.estimates', 'write');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { console.error('[estimator]', e); res.status(500).json({ error: 'server_error' }); });

const editlock = require('../lib/editlock');
const lbLib = require('../lib/leaderboards');
// Everyone with the Estimator screens can SEE every bid; only the bid's own Estimator (or an Owner / Builder) may CHANGE it, and not while someone else has it open for editing.
// Enforced here, not just on the page, so a hand-made request gets the same answer.
async function bidGuard(req, res, next){
  try{
    const id = Number(req.params.id) || 0;
    const [r] = await pool.query('SELECT owner_id, owner_name, status, legacy_number, project_id FROM est_bids WHERE id = ?', [id]);
    if(!r.length) return res.status(404).json({ error: 'not_found' });
    if(r[0].owner_id != null && !editlock.isOwnerish(req.user) && Number(r[0].owner_id) !== Number(req.user.id)){
      // An older (Legacy) bid is filed under Mike Lucas, but any Estimator may work through that list and mark each Won, Lost or back to Legacy. That stays true after it has been marked (it keeps its old Legacy number). Handing off, linking to a project and archiving are still its owner's.
      const older = (r[0].status === 'Legacy' || !!r[0].legacy_number) && !r[0].project_id;
      const statusOnlyPath = (req.method === 'PATCH' && /^\/bids\/\d+$/.test(req.path)) || /\/scopes$/.test(req.path);   // marking Won / Lost is all that is theirs: no details, estimate, hand-off or archive
      if(older && statusOnlyPath && req.user.role_key !== 'pm' && !(req.user.roles || []).every(x => x === 'pm')) req.legacyTriage = true;
      else return res.status(403).json({ error: 'not_your_bid', ownerName: r[0].owner_name || '' });
    }
    const held = await editlock.blockedBy('bid', id, req.user);
    if(held) return res.status(423).json({ error: 'locked', holder: held });
    next();
  }catch(e){ console.error('[estimator] guard', e); res.status(500).json({ error: 'server_error' }); }
}
const ownerOnly = (req, res, next) => editlock.isOwnerish(req.user) ? next() : res.status(403).json({ error: 'owner_only' });
const STATUSES = ['Draft', 'Bidding', 'Won', 'Lost', 'No Bid', 'Legacy'];   // Legacy = an older bid brought in from Joist: kept in Archive, counted in no analytics until it is marked Won or Lost
const SUBMITTED = ['Bidding', 'Won', 'Lost'];          // counts toward "bid this month"
const DEFAULT_QUOTA = { bidTarget: 2200000, convTarget: 12 };
const today = () => new Date().toISOString().slice(0, 10);
const dateOk = v => v == null || v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v);
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const str = (v, n) => v == null ? null : String(v).slice(0, n);
const { normState } = require('../lib/states');
const taxwatch = require('../lib/taxwatch');

const shape = b => ({ id: Number(b.id), name: b.name, locationName: b.location_name || '', storeNumber: b.store_number || '', customer: b.customer || '', address: b.address || '', city: b.city || '', state: b.state || '',
  lat: b.lat == null ? null : Number(b.lat), lon: b.lon == null ? null : Number(b.lon), amount: Number(b.amount), status: b.status,
  ownerId: b.owner_id == null ? null : Number(b.owner_id), ownerName: b.owner_name || '', ownerUsername: b.owner_username || '',
  bidDue: b.bid_due || '', bidSubmitted: b.bid_submitted || '', decidedOn: b.decided_on || '', startDate: b.start_date || '', endDate: b.end_date || '',
  notes: b.notes || '', projectId: b.project_id || null, code: b.project_code || '', legacyNumber: b.legacy_number || '', mergedInto: b.merged_into ? Number(b.merged_into) : null, clonedFrom: b.cloned_from == null ? null : Number(b.cloned_from), archived: !!b.archived, deleted: !!b.deleted_at, deletedAt: b.deleted_at ? Number(b.deleted_at) : null, createdAt: Number(b.created_at), updatedAt: Number(b.updated_at) });

// field name in the API -> column, with a cleaner for each
const FIELDS = {
  name: ['name', v => str(v, 200)], locationName: ['location_name', v => str(v, 160)], storeNumber: ['store_number', v => str(v, 40)], legacyNumber: ['legacy_number', v => str(v, 40)], customer: ['customer', v => str(v, 200)], address: ['address', v => str(v, 255)],
  city: ['city', v => str(v, 100)], state: ['state', v => { const t = str(v, 40); const c = normState(t); return c || (t ? t.trim() : t); }], lat: ['lat', num], lon: ['lon', num], amount: ['amount', v => Math.max(0, num(v) || 0)],
  bidDue: ['bid_due', v => v || null], bidSubmitted: ['bid_submitted', v => v || null], decidedOn: ['decided_on', v => v || null],
  startDate: ['start_date', v => v || null], endDate: ['end_date', v => v || null], notes: ['notes', v => str(v, 20000)]
};
// The project name is made, not typed, from the Overview fields: "<location> #<store> - <city>, <ST>". Every part but the location is optional, so a homeowner, a local business and a
// big-box store all follow one rule: "Walmart #5057-238 - Murfreesboro, TN", "Acme Quarry - Dexter, MO", "John Smith - Nashville, TN", "Google Data Center".
const projectName = require('../lib/projectName');
const composeName = projectName.compose;   // (loc, store, city, state, code): the one project name, same in every branch
const DATE_KEYS = ['bidDue', 'bidSubmitted', 'decidedOn', 'startDate', 'endDate'];

async function history(bidId, user, action, changes){
  await pool.query('INSERT INTO est_bid_history (bid_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [bidId, Date.now(), user.id, user.name, user.username || null, action, changes ? JSON.stringify(changes) : null]);
}
// Status moves fill in the dates that go with them, so quota and conversion stay honest without extra typing.
function statusDates(next, status){
  if(SUBMITTED.includes(status) && !next.bid_submitted) next.bid_submitted = today();
  if((status === 'Won' || status === 'Lost') && !next.decided_on) next.decided_on = today();
  if(status === 'Draft' || status === 'Bidding'){ if(status === 'Draft') next.bid_submitted = null; next.decided_on = null; }
}

// A bid (Draft or Bidding) whose work was supposed to start is treated as Lost (it stays on record and can be cloned; nothing is deleted). Its documents carry into any clone without being copied (see routes/media.js).
// Runs whenever the list is read; the bid keeps its dates and the change is written to its history as "auto_lost".
async function autoLose(){
  const [rows] = await pool.query("SELECT id, status, start_date FROM est_bids WHERE status IN ('Draft', 'Bidding') AND archived = 0 AND start_date IS NOT NULL AND start_date <> '' AND start_date <= ?", [today()]);
  for(const b of rows){
    const [u] = await pool.query("UPDATE est_bids SET status = 'Lost', decided_on = ?, updated_at = ? WHERE id = ? AND status = ?", [b.start_date, Date.now(), b.id, b.status]);
    if(u.affectedRows){ await history(b.id, { id: null, name: 'System', username: null }, 'auto_lost', { status: { from: b.status, to: 'Lost' }, reason: 'project start date ' + b.start_date + ' arrived' }); await audit(null, 'bid.auto_lost', 'bid', b.id, { startDate: b.start_date }, null); }
  }
}

// After hand-off the Project Manager owns the dates: the bid's own dates (Overview & Files, Calendar, Map) follow the project, so every screen agrees.
let lastDateSync = 0;
async function syncProjectDates(){
  if(Date.now() - lastDateSync < 30000) return; lastDateSync = Date.now();
  try{
    const [rows] = await pool.query("SELECT id, start_date, end_date, project_id FROM est_bids WHERE project_id IS NOT NULL AND project_id <> ''");
    if(!rows.length) return;
    const by = new Map(((await require('../lib/handoff').readBoard()).board.projects || []).map(p => [String(p.id), p]));
    for(const r of rows){
      const p = by.get(String(r.project_id)); if(!p) continue;
      const s = ISO_D(p.plannedStart), e = ISO_D(p.plannedEnd); if(!s && !e) continue;
      if((s && s !== (r.start_date || '')) || (e && e !== (r.end_date || ''))) await pool.query('UPDATE est_bids SET start_date = ?, end_date = ?, updated_at = ? WHERE id = ?', [s || r.start_date || null, e || r.end_date || null, Date.now(), r.id]);
    }
  }catch(x){ console.error('project date sync failed', x); }
}
router.get('/bids', R, wrap(async (req, res) => {
  await autoLose(); await syncProjectDates();
  const [rows] = await pool.query('SELECT * FROM est_bids' + (req.query.archived === '1' ? '' : ' WHERE archived = 0') + ' ORDER BY id DESC');   // deleted bids are archived too, so they show only under Archived (flagged "deleted")
  // Won + handed off but no GC contract on file yet -> awaitingContract (drives the "Awaiting Contract" bubble and the Add Contract button)
  const have = new Set((await pool.query('SELECT project_id FROM est_contracts'))[0].map(x => String(x.project_id)));
  const splitN = new Map((await pool.query('SELECT merged_into, COUNT(*) AS c FROM est_bids WHERE merged_into IS NOT NULL GROUP BY merged_into'))[0].map(x => [Number(x.merged_into), Number(x.c) + 1]));   // a project known to be split: the master plus the estimates merged into it
  res.json({ statuses: STATUSES, bids: rows.map(r => Object.assign(shape(r), { splitCount: splitN.get(Number(r.id)) || 0, awaitingContract: r.status === 'Won' && !!r.project_id && !have.has(String(r.project_id)) })) });
}));

router.post('/bids', W, wrap(async (req, res) => {
  const b = req.body || {};
  if(!b.name || !String(b.name).trim()) return res.status(400).json({ error: 'name_required' });
  if(DATE_KEYS.some(k => !dateOk(b[k]))) return res.status(400).json({ error: 'bad_date' });
  const status = b.status == null ? 'Draft' : b.status;
  if(!STATUSES.includes(status)) return res.status(400).json({ error: 'bad_status' });
  const row = {}; for(const [k, [col, clean]] of Object.entries(FIELDS)) if(b[k] !== undefined) row[col] = clean(b[k]);
  row.name = str(String(b.name).trim(), 200); row.status = status;
  statusDates(row, status);
  let owner = req.user;
  if(b.ownerId && Number(b.ownerId) !== Number(req.user.id)){
    if(!editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'forbidden' });
    const [o] = await pool.query('SELECT id, name, username FROM users WHERE id = ?', [Number(b.ownerId)]);
    if(!o.length) return res.status(400).json({ error: 'bad_owner' });
    owner = o[0];
  }
  row.owner_id = owner.id; row.owner_name = owner.name; row.owner_username = owner.username || null;
  row.created_at = row.updated_at = Date.now();
  row.project_code = (await codes.nextCodes(1))[0];   // the company-wide project number, from the first moment the bid exists
  if(String(b.locationName || '').trim()) row.name = composeName(b.locationName, b.storeNumber, b.city, b.state, row.project_code);   // name = Location #Store - City, ST · code
  const cols = Object.keys(row);
  const [ins] = await pool.query('INSERT INTO est_bids (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')', cols.map(c => row[c]));
  await history(ins.insertId, req.user, 'create', { name: row.name, amount: row.amount || 0, status });
  await audit(req.user, 'bid.create', 'bid', ins.insertId, { name: row.name }, req.ip);
  const [r] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [ins.insertId]);
  res.json({ bid: shape(r[0]) });
}));

router.patch('/bids/:id', W, bidGuard, wrap(async (req, res) => {
  const [r] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [Number(req.params.id)]);
  if(!r.length) return res.status(404).json({ error: 'not_found' });
  const cur = r[0], b = req.body || {};
  if(req.legacyTriage && !(Object.keys(b).every(k => k === 'status') && ['Legacy', 'Won', 'Lost'].includes(b.status))) return res.status(403).json({ error: 'not_your_bid', ownerName: cur.owner_name || '', message: 'You can mark an older bid Won or Lost (or switch it); other changes belong to its estimator.' });
  if(DATE_KEYS.some(k => !dateOk(b[k]))) return res.status(400).json({ error: 'bad_date' });
  if(cur.project_id && ((b.startDate !== undefined && String(b.startDate || '') !== String(cur.start_date || '')) || (b.endDate !== undefined && String(b.endDate || '') !== String(cur.end_date || '')))) return res.status(409).json({ error: 'pm_owns_dates', message: 'This bid was handed off. The Project Manager owns the dates now.' });
  if(b.status !== undefined && !STATUSES.includes(b.status)) return res.status(400).json({ error: 'bad_status' });
  if(b.locationName !== undefined && !String(b.locationName || '').trim() && String(cur.location_name || '').trim()) return res.status(400).json({ error: 'location_needed', message: 'The Location name is part of the project name and cannot be cleared.' });
  { const loc = b.locationName !== undefined ? b.locationName : cur.location_name, st = b.storeNumber !== undefined ? b.storeNumber : cur.store_number, ct = b.city !== undefined ? b.city : cur.city, sa = b.state !== undefined ? b.state : cur.state;
    if(String(loc || '').trim()) b.name = composeName(loc, st, ct, sa, cur.project_code);   // the name is always made from the fields; a typed name is ignored
    else if(cur.project_id) delete b.name;                                    // a handed-off project's name is never typed
  }
  if(b.name !== undefined && !String(b.name).trim()) return res.status(400).json({ error: 'name_required' });
  const next = {}, changes = {};
  for(const [k, [col, clean]] of Object.entries(FIELDS)){
    if(b[k] === undefined) continue;
    const v = clean(b[k]);
    if(String(v == null ? '' : v) !== String(cur[col] == null ? '' : cur[col])){ next[col] = v; changes[k] = { from: cur[col] == null ? null : cur[col], to: v }; }
  }
  if(b.status !== undefined && b.status !== cur.status){ next.status = b.status; changes.status = { from: cur.status, to: b.status }; const merged = Object.assign({ bid_submitted: cur.bid_submitted, decided_on: cur.decided_on }, next);
    if(cur.status === 'Legacy' && (b.status === 'Won' || b.status === 'Lost') && !merged.decided_on && cur.bid_submitted) merged.decided_on = cur.bid_submitted;   // an older bid is counted in the month it was bid, not the month somebody got round to marking it
    statusDates(merged, b.status);
    for(const c of ['bid_submitted', 'decided_on']) if(merged[c] !== cur[c]){ next[c] = merged[c]; } }
  if(!Object.keys(next).length) return res.json({ bid: shape(cur), unchanged: true });
  next.updated_at = Date.now();
  const cols = Object.keys(next);
  await pool.query('UPDATE est_bids SET ' + cols.map(c => c + ' = ?').join(', ') + ' WHERE id = ?', cols.map(c => next[c]).concat([cur.id]));
  await history(cur.id, req.user, 'update', changes);
  await audit(req.user, 'bid.update', 'bid', cur.id, changes, req.ip);
  if(cur.project_id && next.name){ try{ await handoff.renameProjects({ [cur.project_id]: next.name }, req.user.role_key || 'owner'); }catch(e){ console.error('[name sync]', e.message); } }   // the PM project always carries the bid's name
  if(changes.status && changes.status.from === 'Draft' && changes.status.to === 'Bidding') aiLearn.captureEdits(cur.id, req.user).catch(e => console.error('[ai-learn]', e.message));   // underground: what the Estimator changed in the AI's lines
  const [n] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [cur.id]);
  res.json({ bid: shape(n[0]) });
}));

for(const [verb, flag] of [['archive', 1], ['unarchive', 0]]){
  router.post('/bids/:id/' + verb, W, bidGuard, wrap(async (req, res) => {
    const [r] = await pool.query('SELECT id FROM est_bids WHERE id = ?', [Number(req.params.id)]);
    if(!r.length) return res.status(404).json({ error: 'not_found' });
    await pool.query('UPDATE est_bids SET archived = ?, updated_at = ? WHERE id = ?', [flag, Date.now(), r[0].id]);
    await history(r[0].id, req.user, verb, null); await audit(req.user, 'bid.' + verb, 'bid', r[0].id, null, req.ip);
    res.json({ ok: true });
  }));
}

// Delete / undo delete (Owner and Builder). A "delete" hides the bid everywhere (lists, search, numbers, analytics) with a short Undo on screen. The record itself is kept
// (deleted_at + history + audit), so nothing is ever truly lost. A bid that was handed off to the PM cannot be deleted (a project depends on it).
const DEL_OWNER = requirePerm('admin.users', 'write');
// Delete to the Trash: the Owner / Builder, and a login holding both the Estimator and PM roles. Reviving (without a clone) stays with the Owner / Builder.
const DEL = (req, res, next) => editlock.isEstimatorRole(req.user) ? W(req, res, next) : DEL_OWNER(req, res, next);
const canTrash = (req, res, next) => (editlock.isOwnerish(req.user) || editlock.isEstimatorRole(req.user)) ? next() : res.status(403).json({ error: 'owner_only' });
// Deleting a handed-off bid also sends its PM project to the Trash (an Estimator can retract a job whose contract fell through). Owner, Builder and any Estimator; a plain PM cannot.
const canProject = u => editlock.isOwnerish(u) || editlock.isEstimatorRole(u);
const projectGate = (req, res, next) => canProject(req.user) ? next() : res.status(403).json({ error: 'owner_only' });
router.post('/bids/delete', DEL, canTrash, wrap(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0))].slice(0, 500);
  if(!ids.length) return res.status(400).json({ error: 'no_bids' });
  const withProjects = canProject(req.user) && !!(req.body && req.body.withProjects);   // Owner / Builder confirmed: also delete the PM project of a handed-off bid (it goes to the PM Trash; reviving it means cloning the bid)
  let [rows] = await pool.query('SELECT id, name, project_id, deleted_at, owner_id FROM est_bids WHERE id IN (' + ids.map(() => '?').join(',') + ')', ids);
  const deleted = [], blocked = [], now = Date.now();
  if(!editlock.isOwnerish(req.user)){ const mine = [], other = rows.filter(b => !b.deleted_at && b.owner_id != null && Number(b.owner_id) !== Number(req.user.id)); rows.forEach(b => { if(!other.includes(b)) mine.push(b); }); other.forEach(b => blocked.push({ id: Number(b.id), name: b.name, why: 'it belongs to another estimator' })); rows = mine; }
  const handed = rows.filter(b => !b.deleted_at && b.project_id);
  let gone = new Set(), keep = new Map(), risk = new Map();
  if(!withProjects && handed.length){ const P = new Map(((await handoff.readBoard()).board.projects || []).map(p => [String(p.id), p])); handed.forEach(b => { const p = P.get(String(b.project_id)); if(p) risk.set(String(b.project_id), handoff.moneyBlock(p)); }); }
  if(withProjects && handed.length){
    const r = await handoff.removeProjects(handed.map(b => b.project_id), req.user.role_key || 'owner', req.user.name, editlock.isOwnerish(req.user) ? null : { userId: req.user.id });
    gone = new Set(r.removed); (r.kept || []).forEach(k => keep.set(String(k.id), k.why));
    if(r.removed.length) await audit(req.user, 'project.delete_from_bid', 'project', r.removed.join(','), { count: r.removed.length }, req.ip);
  }
  for(const b of rows){
    if(b.deleted_at) continue;
    if(b.project_id){
      if(!withProjects){ blocked.push({ id: Number(b.id), name: b.name, why: 'handed off to the Project Manager', canForce: canProject(req.user), risk: risk.get(String(b.project_id)) || '' }); continue; }
      if(!gone.has(String(b.project_id))){ blocked.push({ id: Number(b.id), name: b.name, why: 'its project was kept: ' + (keep.get(String(b.project_id)) || 'it could not be removed') }); continue; }
    }
    await pool.query('UPDATE est_bids SET archived = 1, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, b.id]);
    await history(b.id, req.user, 'deleted', { name: b.name, projectRemoved: b.project_id ? true : undefined }); deleted.push(Number(b.id));
  }
  if(deleted.length) await audit(req.user, 'bid.delete', 'bid', deleted.join(','), { count: deleted.length }, req.ip);
  res.json({ ok: true, deleted, blocked });
}));
// The PM side deleted a project (Owner / Builder): hide its bid too, so the project disappears everywhere. The bid is kept (soft delete) and can be restored from Archived.
router.post('/bids/hide-for-projects', DEL, projectGate, wrap(async (req, res) => {
  const pids = [...new Set((Array.isArray(req.body && req.body.projectIds) ? req.body.projectIds : []).map(String).filter(Boolean))].slice(0, 500);
  if(!pids.length) return res.json({ ok: true, hidden: [] });
  const live = new Set(((await handoff.readBoard()).board.projects || []).map(p => String(p.id)));   // a bid is only hidden once its project is really off the board (a project the server kept stays visible)
  const [rows] = await pool.query('SELECT id, name, project_id FROM est_bids WHERE deleted_at IS NULL AND project_id IN (' + pids.map(() => '?').join(',') + ')', pids).then(([r]) => [r.filter(b => !live.has(String(b.project_id)))]), now = Date.now(), hidden = [];
  for(const b of rows){ await pool.query('UPDATE est_bids SET archived = 1, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, b.id]); await history(b.id, req.user, 'deleted', { name: b.name, via: 'its PM project was deleted' }); hidden.push(Number(b.id)); }
  if(hidden.length) await audit(req.user, 'bid.delete', 'bid', hidden.join(','), { count: hidden.length, via: 'pm_project_deleted' }, req.ip);
  res.json({ ok: true, hidden });
}));
router.post('/bids/undelete', DEL, ownerOnly, wrap(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0))].slice(0, 500);
  if(!ids.length) return res.status(400).json({ error: 'no_bids' });
  const [rows] = await pool.query('SELECT id FROM est_bids WHERE deleted_at IS NOT NULL AND id IN (' + ids.map(() => '?').join(',') + ')', ids); const back = [], now = Date.now();
  const bd = (await handoff.readBoard()).board, onBoard = new Set((bd.projects || []).map(p => String(p.id))), trashed = new Set((bd.deletedProjects || []).map(p => String(p.id))), skipped = [];
  for(const b of rows){
    const [pr] = await pool.query('SELECT project_id, name FROM est_bids WHERE id = ?', [b.id]), pid = pr[0] && pr[0].project_id ? String(pr[0].project_id) : '';
    if(pid && trashed.has(pid)){ skipped.push({ id: Number(b.id), name: pr[0].name, why: 'its project was deleted. To bring it back, Clone this bid (it goes through the normal estimate and hand-off again)' }); continue; }
    await pool.query('UPDATE est_bids SET archived = 0, deleted_at = NULL, updated_at = ? WHERE id = ?', [now, b.id]);
    if(pid && !onBoard.has(pid)) await pool.query('UPDATE est_bids SET project_id = NULL WHERE id = ?', [b.id]);   // its project is long gone: the bid comes back as a plain bid
    await history(b.id, req.user, 'undeleted', null); back.push(Number(b.id));
  }
  if(back.length) await audit(req.user, 'bid.undelete', 'bid', back.join(','), { count: back.length }, req.ip);
  res.json({ ok: true, restored: back, skipped });
}));

// Revive a deleted project (Owner / Builder). mode 'asis': the project comes back on the PM board exactly as it was, with its bid. mode 'clone': a new Draft bid is cloned from the original and goes through the estimate and hand-off again (the deleted record stays as history).
router.post('/bids/revive', DEL, canTrash, wrap(async (req, res) => {
  const pid = String((req.body && req.body.projectId) || ''), mode = req.body && req.body.mode === 'clone' ? 'clone' : 'asis';
  if(mode === 'asis' && !editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'owner_only', message: 'Only an Owner or the Builder can revive a project as it was. Clone it instead.' });
  if(!pid) return res.status(400).json({ error: 'no_project' });
  const [bids] = await pool.query('SELECT id, name FROM est_bids WHERE project_id = ? ORDER BY id', [pid]);
  if(mode === 'clone'){
    if(!bids.length) return res.status(404).json({ error: 'no_bid', message: 'This project was not created from an Estimator bid, so there is nothing to clone. Revive it as is instead.' });
    const bid = await cloneBid(bids[0].id, req.user, req.ip);
    return res.json({ ok: true, mode, bid });
  }
  const back = await handoff.reviveProject(pid, req.user.role_key || 'owner', req.user.name);
  const live = back || ((await handoff.readBoard()).board.projects || []).some(p => String(p.id) === pid);
  if(!back && !live && !bids.length) return res.status(404).json({ error: 'not_in_trash', message: 'That project is not in the Trash.' });
  const now = Date.now();
  for(const b of bids){ await pool.query('UPDATE est_bids SET archived = 0, deleted_at = NULL, updated_at = ?' + (live ? '' : ', project_id = NULL') + ' WHERE id = ?', [now, b.id]); await history(b.id, req.user, 'undeleted', { via: 'its project was revived' }); }
  await audit(req.user, 'project.revive', 'project', pid, { bids: bids.map(b => Number(b.id)) }, req.ip);
  res.json({ ok: true, mode, bids: bids.map(b => Number(b.id)) });
}));
// Delete FOREVER (Owner / Builder, typed DELETE): only things already in the Trash / Archive. A project leaves the PM Trash; its bids and their estimate, scope-of-work and scope rows are erased. The change history and the audit log keep a line saying who did it. A backup of the PM board is saved first.
router.post('/bids/purge', DEL_OWNER, ownerOnly, wrap(async (req, res) => {
  if(!req.body || req.body.confirm !== 'DELETE') return res.status(400).json({ error: 'confirm', message: 'Type DELETE to confirm.' });
  const many = [...new Set((Array.isArray(req.body.projectIds) ? req.body.projectIds : []).map(x => String(x || '')).filter(Boolean))].slice(0, 200);
  if(many.length){   // several projects from the Trash at once
    const [mb] = await pool.query('SELECT id, name, deleted_at, project_id FROM est_bids WHERE project_id IN (' + many.map(() => '?').join(',') + ')', many);
    const live = mb.filter(b => !b.deleted_at); const liveP = new Set(live.map(b => String(b.project_id)));
    const board = (await handoff.readBoard()).board, inTrash = new Set((board.deletedProjects || []).map(p => String(p.id))), onBoard = new Set((board.projects || []).map(p => String(p.id)));
    const ok = many.filter(id => inTrash.has(id) && !onBoard.has(id) && !liveP.has(id)), skipped = many.filter(id => !ok.includes(id));
    const gone = await handoff.purgeProjects(ok, req.user.role_key || 'owner');
    for(const b of mb.filter(x => x.deleted_at && gone.includes(String(x.project_id)))){
      for(const t of ['est_estimates', 'est_sow', 'est_scope_status']){ try{ await pool.query('DELETE FROM ' + t + ' WHERE bid_id = ?', [b.id]); }catch(e){ console.error('purge ' + t, e.message); } }
      await pool.query('DELETE FROM est_bids WHERE id = ? AND deleted_at IS NOT NULL', [b.id]);
      await history(b.id, req.user, 'purged', { name: b.name });
    }
    await audit(req.user, 'project.purge_many', 'project', gone.join(','), { projects: gone, skipped }, req.ip);
    return res.json({ ok: true, projectsRemoved: gone.length, skipped: skipped.length });
  }
  const pid = String(req.body.projectId || ''), bidIds = [...new Set((Array.isArray(req.body.bidIds) ? req.body.bidIds : []).map(Number).filter(n => n > 0))].slice(0, 200);
  let bids = [];
  if(pid){ const [r] = await pool.query('SELECT id, name, deleted_at FROM est_bids WHERE project_id = ?', [pid]); bids = r; }
  if(bidIds.length){ const [r] = await pool.query('SELECT id, name, deleted_at FROM est_bids WHERE id IN (' + bidIds.map(() => '?').join(',') + ')', bidIds); bids = bids.concat(r.filter(x => !bids.some(y => y.id === x.id))); }
  const live = bids.filter(b => !b.deleted_at); if(live.length) return res.status(409).json({ error: 'not_deleted', message: 'These are not in the Trash yet: ' + live.slice(0, 5).map(b => '"' + b.name + '"').join(', ') + '. Delete them first.' });
  let projectGone = false; if(pid) projectGone = await handoff.purgeProject(pid, req.user.role_key || 'owner');
  for(const b of bids){
    for(const t of ['est_estimates', 'est_sow', 'est_scope_status']){ try{ await pool.query('DELETE FROM ' + t + ' WHERE bid_id = ?', [b.id]); }catch(e){ console.error('purge ' + t, e.message); } }
    await pool.query('DELETE FROM est_bids WHERE id = ? AND deleted_at IS NOT NULL', [b.id]);
    await history(b.id, req.user, 'purged', { name: b.name });
  }
  await audit(req.user, 'bid.purge', pid ? 'project' : 'bid', pid || bids.map(b => b.id).join(','), { bids: bids.map(b => Number(b.id)), projectRemoved: projectGone }, req.ip);
  res.json({ ok: true, bids: bids.map(b => Number(b.id)), projectRemoved: projectGone });
}));
// A cheap "has anything on this bid been saved since?" check for people who are watching it while someone else edits.
router.get('/bids/:id/stamp', R, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const [b] = await pool.query('SELECT updated_at FROM est_bids WHERE id = ?', [id]); if(!b.length) return res.status(404).json({ error: 'not_found' });
  const [e] = await pool.query('SELECT updated_at, updated_by FROM est_estimates WHERE bid_id = ?', [id]).catch(() => [[]]);
  const [s] = await pool.query('SELECT updated_at, updated_by FROM est_sow WHERE bid_id = ?', [id]).catch(() => [[]]);
  const parts = [{ at: Number(b[0].updated_at) || 0, by: '' }].concat(e.map(x => ({ at: Number(x.updated_at) || 0, by: x.updated_by || '' })), s.map(x => ({ at: Number(x.updated_at) || 0, by: x.updated_by || '' })));
  const top = parts.sort((x, y) => y.at - x.at)[0];
  res.json({ at: top.at, by: top.by });
}));
router.get('/bids/:id/history', R, wrap(async (req, res) => {
  const [h] = await pool.query('SELECT * FROM est_bid_history WHERE bid_id = ? ORDER BY id DESC', [Number(req.params.id)]);
  res.json({ history: h.map(x => ({ at: Number(x.at), name: x.user_name, username: x.user_username, action: x.action, changes: x.changes ? JSON.parse(x.changes) : null })) });
}));

// ---- quota -----------------------------------------------------------------
async function quotaFor(userId, company){
  const [q] = await pool.query('SELECT * FROM est_quotas WHERE user_id = ?', [userId]);
  const bidTarget = q.length ? Number(q[0].bid_target) : DEFAULT_QUOTA.bidTarget, convTarget = q.length ? Number(q[0].conv_target) : DEFAULT_QUOTA.convTarget;
  const now = new Date(), month = now.toISOString().slice(0, 7);
  const since = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()).toISOString().slice(0, 10);
  const [mine] = company ? await pool.query('SELECT status, amount, bid_submitted, decided_on FROM est_bids WHERE deleted_at IS NULL AND archived = 0') : await pool.query('SELECT status, amount, bid_submitted, decided_on FROM est_bids WHERE owner_id = ? AND archived = 0 AND deleted_at IS NULL', [userId]);
  let bidThisMonth = 0, bidCount = 0, wonAmt = 0, lostAmt = 0, won = 0, lost = 0;
  for(const b of mine){
    const amt = Number(b.amount);
    if(SUBMITTED.includes(b.status) && b.bid_submitted && b.bid_submitted.slice(0, 7) === month){ bidThisMonth += amt; bidCount++; }
    if(b.decided_on && b.decided_on >= since){ if(b.status === 'Won'){ wonAmt += amt; won++; } if(b.status === 'Lost'){ lostAmt += amt; lost++; } }
  }
  const decidedAmt = wonAmt + lostAmt, decided = won + lost;
  return { userId, month, bidTarget, convTarget, bidThisMonth, bidCount, pctOfQuota: bidTarget ? Math.round(bidThisMonth / bidTarget * 1000) / 10 : 0,
    // Conversion = dollars won / dollars decided (won + lost) over the trailing 12 months. Counts are returned too.
    conversion: decidedAmt ? Math.round(wonAmt / decidedAmt * 1000) / 10 : null, conversionByCount: decided ? Math.round(won / decided * 1000) / 10 : null,
    wonAmount: wonAmt, lostAmount: lostAmt, won, lost, windowStart: since, custom: q.length > 0, company: !!company };
}
router.get('/quota', R, wrap(async (req, res) => {
  if(req.query.all === '1' && canSeeAll(req)) return res.json(await quotaFor(req.user.id, true));   // the Owner / Builder see the company's month, not a personal quota
  let uid = req.user.id;
  if(req.query.userId && Number(req.query.userId) !== Number(req.user.id)){
    if(!editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'forbidden' });
    uid = Number(req.query.userId);
  }
  res.json(await quotaFor(uid));
}));
// Everyone's standing, for the Owner / Builder.
router.get('/quota/all', requirePerm('admin.users', 'read'), ownerOnly, wrap(async (req, res) => {
  const [us] = await pool.query("SELECT DISTINCT u.id, u.name, u.username FROM users u JOIN est_bids b ON b.owner_id = u.id WHERE u.status = 'active'");
  const [q] = await pool.query("SELECT u.id, u.name, u.username FROM users u WHERE u.status = 'active' AND (u.role_key = 'estimator' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'estimator'))");
  const seen = {}; const people = [...q, ...us].filter(u => !seen[u.id] && (seen[u.id] = 1));
  res.json({ people: await Promise.all(people.map(async u => Object.assign({ name: u.name, username: u.username }, await quotaFor(Number(u.id))))) });
}));
router.put('/quota/:userId', requirePerm('admin.users', 'write'), wrap(async (req, res) => {
  const uid = Number(req.params.userId), bt = num(req.body && req.body.bidTarget), ct = num(req.body && req.body.convTarget);
  if(bt == null || bt < 0 || ct == null || ct < 0 || ct > 100) return res.status(400).json({ error: 'bad_quota' });
  const [u] = await pool.query('SELECT id FROM users WHERE id = ?', [uid]);
  if(!u.length) return res.status(404).json({ error: 'not_found' });
  await pool.query('DELETE FROM est_quotas WHERE user_id = ?', [uid]);
  await pool.query('INSERT INTO est_quotas (user_id, bid_target, conv_target, updated_at) VALUES (?, ?, ?, ?)', [uid, bt, ct, Date.now()]);
  await audit(req.user, 'quota.set', 'user', uid, { bidTarget: bt, convTarget: ct }, req.ip);
  res.json(await quotaFor(uid));
}));

// ---- read-only windows into the PM board -------------------------------------
async function board(){
  const [rows] = await pool.query('SELECT data_json FROM board_data WHERE id = 1').catch(() => [[]]);
  if(!rows.length) return { projects: [], people: [] };
  try{ const o = JSON.parse(rows[0].data_json); return { projects: Array.isArray(o.projects) ? o.projects : [], people: Array.isArray(o.people) ? o.people : [] }; }catch(e){ return { projects: [], people: [] }; }
}
// Only names, places and dates: no contract prices, no crew assignments, no notes.
router.get('/active-jobs', requirePerm('pm.projects', 'read'), wrap(async (req, res) => {
  const b = await board();
  res.json({ jobs: b.projects.filter(p => !p.closed && p.status !== 'Completed').map(p => ({ id: String(p.id), name: p.name || '', customer: p.customer || '', city: p.city || '', state: p.state || '',
    lat: typeof p.lat === 'number' ? p.lat : null, lon: typeof p.lon === 'number' ? p.lon : null, status: p.status || '', start: p.plannedStart || '', end: p.plannedEnd || '', pmUserId: p.pmUserId == null ? null : Number(p.pmUserId) })) });
}));
// No pay rates, no contact details: the PM manages the workforce.
router.get('/crew', requirePerm('pm.people', 'read'), wrap(async (req, res) => {
  const b = await board();
  res.json({ people: b.people.map(p => ({ id: String(p.id), type: p.type || '', name: p.name || '', trade: p.trade || '', city: p.city || '', state: p.state || '', availability: p.availability || '' })) });
}));

// The estimate itself (lines, rows, tax, notes) is stored whole, as the customer sees it. Saves are refused if someone saved a newer copy meanwhile.
router.get('/bids/:id/estimate', R, wrap(async (req, res) => {
  const [e] = await pool.query('SELECT doc, updated_at FROM est_estimates WHERE bid_id = ?', [Number(req.params.id) || 0]);
  if(!e.length) return res.json({ estimate: null, updatedAt: null });
  let doc = null; try{ doc = JSON.parse(e[0].doc); }catch(x){}
  res.json({ estimate: doc, updatedAt: Number(e[0].updated_at) });
}));

// Plain-English list of what really changed between two saved estimates (empty = nothing the customer or the numbers would notice).
function estDiff(oldDoc, nu){
  const out = [], money = n => '$' + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const live = l => !(l && l.kind === 'general' && !(Number(l.amount) > 0) && !(l.rows || []).some(r => r && String(r.text || '').trim()));
  const od = oldDoc && Array.isArray(oldDoc.lines) ? oldDoc : { lines: [] };
  const ol = new Map(od.lines.filter(live).map(l => [l.id, l])), nl = new Map(nu.lines.filter(live).map(l => [l.id, l]));
  const nm = l => String(l.title || 'Untitled line').slice(0, 60), rowsOf = l => (l.rows || []).map(r => r.text).join('\n');
  for(const [id, l] of nl){
    if(!ol.has(id)){ out.push('Added line "' + nm(l) + '"' + (Number(l.amount) > 0 ? ' (' + money(l.amount) + ')' : '')); continue; }
    const o = ol.get(id);
    if(nm(o) !== nm(l)) out.push('Renamed line "' + nm(o) + '" to "' + nm(l) + '"');
    if((Number(o.amount) || 0) !== (Number(l.amount) || 0)) out.push('"' + nm(l) + '" price ' + money(o.amount) + ' to ' + money(l.amount));
    if((Number(o.mod) || 0) !== (Number(l.mod) || 0)) out.push('"' + nm(l) + '" modifier ' + money(o.mod) + ' to ' + money(l.mod));
    if(rowsOf(o) !== rowsOf(l)) out.push('Changed the wording under "' + nm(l) + '"');
    if((o.scope || '') !== (l.scope || '')) out.push('Moved "' + nm(l) + '" to ' + (l.scope || 'Structural Steel'));
    if(!!o.reviewed !== !!l.reviewed && l.reviewed) out.push('Marked "' + nm(l) + '" reviewed');
  }
  for(const [id, l] of ol) if(!nl.has(id)) out.push('Removed line "' + nm(l) + '"' + (Number(l.amount) > 0 ? ' (' + money(l.amount) + ')' : ''));
  const ordO = od.lines.filter(live).map(l => l.id).filter(id => nl.has(id)).join(), ordN = nu.lines.filter(live).map(l => l.id).filter(id => ol.has(id)).join();
  if(ordO !== ordN && !out.length) out.push('Reordered lines');
  const nt = a => (Array.isArray(a) ? a : []).join('\n').trim();
  if(nt(od.notes) !== nt(nu.notes)) out.push('Changed the Notes');
  const rest = d => { const c = Object.assign({}, d); delete c.lines; delete c.notes; delete c.aiBase; delete c.aiRun; delete c.updatedAt; return JSON.stringify(c); };
  if(oldDoc && rest(oldDoc) !== rest(nu)) out.push('Changed estimate details (customer, tax or terms)');
  return out;
}
router.put('/bids/:id/estimate', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, est = req.body && req.body.estimate;
  const [b] = await pool.query('SELECT id, archived, status FROM est_bids WHERE id = ?', [id]);
  if(!b.length) return res.status(404).json({ error: 'not_found' });
  if(Number(b[0].archived)) return res.status(409).json({ error: 'archived' });
  if(['Won', 'Legacy'].includes(b[0].status)) return res.status(409).json({ error: 'closed_clone_instead' });   // Won, Lost and Legacy bids stay exactly as they are; clone to revise
  if(b[0].status === 'Lost') return res.status(409).json({ error: 'lost_clone_instead' });   // a Lost bid is kept exactly as submitted; clone it to revise
  if(!est || !Array.isArray(est.lines) || est.lines.length > 400) return res.status(400).json({ error: 'bad_estimate' });
  const doc = JSON.stringify(est); if(doc.length > 2000000) return res.status(413).json({ error: 'too_large' });
  const [cur] = await pool.query('SELECT doc, updated_at FROM est_estimates WHERE bid_id = ?', [id]); const now = Date.now();
  let prev = null; if(cur.length){ try{ prev = JSON.parse(cur[0].doc); }catch(x){} }
  if(b[0].status === 'Bidding' && prev){   // a Submitted bid is locked: recording what was sent is fine, changing the estimate is not (move it back to Draft, or clone it)
    const strip = d => { const c = Object.assign({}, d); delete c.submissions; delete c.aiBase; delete c.aiRun; delete c.updatedAt; return c; };
    if(estDiff(strip(prev), strip(est)).length) return res.status(409).json({ error: 'closed_clone_instead' });
  }
  if(cur.length){
    if(req.body.updatedAt != null && Number(req.body.updatedAt) !== Number(cur[0].updated_at)) return res.status(409).json({ error: 'changed_elsewhere' });
    await pool.query('UPDATE est_estimates SET doc = ?, updated_at = ?, updated_by = ? WHERE bid_id = ?', [doc, now, req.user.name, id]);
  }else await pool.query('INSERT INTO est_estimates (bid_id, doc, updated_at, updated_by) VALUES (?, ?, ?, ?)', [id, doc, now, req.user.name]);
  await syncBidAmount(id, est);   // the bid's price (header, monthly totals) always follows the estimate while the bid is a Draft or Submitted
  const sub = est.lines.filter(l => !l.forScope).reduce((a, l) => a + (Number(l.amount) || 0), 0);
  const what = estDiff(prev, est);   // opening and closing a box, or adding then deleting a line, changes nothing: no history entry
  if(what.length) await history(id, req.user, 'estimate', { what: what.slice(0, 25), more: what.length > 25 ? what.length - 25 : undefined, lines: est.lines.length, subtotal: Math.round(sub * 100) / 100 });
  await audit(req.user, 'estimator.estimate_save', 'bid', id, { lines: est.lines.length }, req.ip);
  res.json({ ok: true, updatedAt: now });
}));

// A Draft or Submitted bid's price is its estimate's total (what the contract would be), so it never shows $0 next to a priced estimate.
async function syncBidAmount(id, est){
  try{
    const [b] = await pool.query('SELECT status, amount, legacy_number, merged_into, full_amount FROM est_bids WHERE id = ?', [id]);
    if(!b.length || b[0].legacy_number || b[0].merged_into || Number(b[0].full_amount) || !['Draft', 'Bidding'].includes(b[0].status)) return;
    const total = handoff.pricing(est).master.total;   // the bid's price is the Master (whole job) price
    if(Math.abs(total - (Number(b[0].amount) || 0)) > 0.004) await pool.query('UPDATE est_bids SET amount = ?, updated_at = ? WHERE id = ?', [total, Date.now(), id]);
  }catch(e){ console.error('[amount-sync]', e.message); }
}
// One pass at start-up for bids saved before this existed.
setTimeout(async () => { try{
  const [rows] = await pool.query("SELECT b.id, b.amount, e.doc FROM est_bids b JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL AND b.legacy_number IS NULL AND b.merged_into IS NULL AND b.full_amount IS NULL AND b.status IN ('Draft','Bidding')");
  for(const r of rows){ let d = null; try{ d = JSON.parse(r.doc); }catch(e){} if(d && Array.isArray(d.lines)) await syncBidAmount(r.id, d); }
}catch(e){ console.error('[amount-backfill]', e.message); } }, 45000);
// ---------- Scope of Work: the itemized tasks the Estimator builds on the bid. They carry into the PM at hand-off, where progress is 0-100% per task. ----------
// A bid cannot be handed off until its Scope of Work is marked complete (and has at least one task).
const SOW_MAX = 300;
async function readSow(bidId){
  const [r] = await pool.query('SELECT doc, complete, updated_at, updated_by FROM est_sow WHERE bid_id = ?', [bidId]);
  if(!r.length) return { tasks: [], complete: false, updatedAt: null, updatedBy: '', schedule: cleanSchedule(null), suggestion: null };
  let d = {}; try{ d = JSON.parse(r[0].doc) || {}; }catch(e){}
  return { tasks: Array.isArray(d.tasks) ? d.tasks : [], complete: !!Number(r[0].complete), updatedAt: Number(r[0].updated_at), updatedBy: r[0].updated_by || '', schedule: cleanSchedule(d.schedule), suggestion: d.suggestion || null };
}
// Scope & Schedule: what the PM needs to plan the job. Filled in by the Estimator (or proposed by the AI) and carried into the project at hand-off.
const ISO_D = v => /^\d{4}-\d\d-\d\d$/.test(String(v || '')) ? String(v) : '';
function cleanSchedule(s, skills){
  s = s || {}; const n = (v, lo, hi) => { if(v === '' || v == null) return null; const x = Number(v); return Number.isFinite(x) && x >= lo && x <= hi ? Math.round(x * 100) / 100 : null; };
  let sk = (Array.isArray(s.requiredSkills) ? s.requiredSkills : []).map(x => String(x).slice(0, 80));
  if(Array.isArray(skills)) sk = sk.filter(x => skills.includes(x));
  return { crewNeeded: Math.round(n(s.crewNeeded, 1, 99) || 1), estimatedHours: n(s.estimatedHours, 0, 24), manDays: n(s.manDays, 0, 100000), requiredSkills: [...new Set(sk)], plannedStart: ISO_D(s.plannedStart), plannedEnd: ISO_D(s.plannedEnd), fromAi: (Array.isArray(s.fromAi) ? s.fromAi : []).filter(k => ['crewNeeded', 'estimatedHours', 'manDays', 'requiredSkills', 'plannedEnd'].includes(k)) };
}
const lineSig = l => String(l.title || '').trim().toLowerCase() + '|' + (Math.round((Number(l.amount) || 0) * 100) / 100);
const livePriced = l => l && !l.alt && ((Number(l.amount) || 0) > 0) && String(l.title || '').trim();
// What changed in the estimate since each task was written (a clone/revision): tasks are kept, only flagged for a quick look.
async function sowDrift(bidId, tasks){
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [bidId]); let doc = null; try{ doc = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}
  const lines = doc && Array.isArray(doc.lines) ? doc.lines.filter(l => !l.forScope) : [], by = new Map(lines.map(l => [String(l.id || ''), l])), linked = new Set(tasks.filter(t => t.lineId).map(t => t.lineId));
  const changed = [], removed = [];
  for(const t of tasks){ if(!t.lineId) continue; const l = by.get(t.lineId); if(!l || !livePriced(l)) removed.push(t.id); else if(t.lineSig && t.lineSig !== lineSig(l)) changed.push(t.id); }
  const added = lines.filter(l => livePriced(l) && l.id && !linked.has(String(l.id))).map(l => ({ lineId: String(l.id), title: String(l.title).trim().slice(0, 200), sig: lineSig(l) }));
  return { changed, removed, added: tasks.some(t => t.lineId) ? added : [] };
}
async function boardSkills(){ try{ const b = await require('../lib/handoff').readBoard(); return Array.isArray(b.board.skills) ? b.board.skills.map(String) : []; }catch(e){ return []; } }
router.get('/bids/:id/sow', R, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, sw = await readSow(id), [b] = await pool.query('SELECT start_date, end_date, project_id FROM est_bids WHERE id = ?', [id]), skills = await boardSkills();
  let live = false;
  if(b.length && b[0].project_id){   // handed off: the Project Manager owns these now, so show the project's live values (read only here)
    try{ const bd = (await require('../lib/handoff').readBoard()).board, p = (bd.projects || []).find(x => String(x.id) === String(b[0].project_id));
      if(p){ live = true; sw.schedule = cleanSchedule({ crewNeeded: p.crewNeeded, estimatedHours: p.estimatedHours, manDays: p.manDays, requiredSkills: p.requiredSkills, plannedStart: p.plannedStart, plannedEnd: p.plannedEnd }); } }catch(e){}
  } else if(b.length){   // not handed off: the dates are the bid's own (Overview & Files), so both screens always agree
    if(ISO_D(b[0].start_date)) sw.schedule.plannedStart = b[0].start_date; if(ISO_D(b[0].end_date)) sw.schedule.plannedEnd = b[0].end_date; }
  res.json(Object.assign(sw, { live, drift: await sowDrift(id, sw.tasks), skills, bidStart: b.length ? b[0].start_date || '' : '', bidEnd: b.length ? b[0].end_date || '' : '' }));
}));
// Propose the Scope & Schedule from the estimate (and the bid's dates). Nothing is applied: the Estimator reviews it and accepts or dismisses.
const addWorkdays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); let left = Math.max(0, Math.round(n)); while(left > 0){ d.setDate(d.getDate() + 1); if(d.getDay() !== 0 && d.getDay() !== 6) left--; } return d.toISOString().slice(0, 10); };
router.post('/bids/:id/sow/suggest', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0; const key = process.env.ANTHROPIC_API_KEY; if(!key) return res.status(503).json({ error: 'ai_not_configured', message: 'The AI key is not set up on the server yet.' });
  const [b] = await pool.query('SELECT name, customer, city, state, start_date, end_date FROM est_bids WHERE id = ?', [id]); if(!b.length) return res.status(404).json({ error: 'not_found' });
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [id]); let doc = null; try{ doc = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}
  const lines = doc && Array.isArray(doc.lines) ? doc.lines.filter(l => !l.forScope).filter(livePriced) : []; if(!lines.length) return res.status(400).json({ error: 'no_estimate', message: 'The estimate has no priced lines yet.' });
  const skills = await boardSkills(), ai = require('../lib/estimatorAi'), cur = await readSow(id);
  const txt = lines.map(l => '- ' + String(l.title).trim() + ' ($' + (Number(l.amount) || 0).toFixed(2) + ')' + ((l.rows || []).filter(r => r && String(r.text || '').trim()).slice(0, 8).map(r => '\n    ' + String(r.text).trim().slice(0, 240) + (Number(r.qty) ? ' [qty ' + r.qty + (r.price ? ' x $' + r.price : '') + ']' : '')).join(''))).join('\n').slice(0, 24000);
  const tool = { name: 'propose_schedule', description: 'Propose the crew, labor and skillsets for the job described by the estimate.', input_schema: { type: 'object', properties: {
    crewNeeded: { type: 'integer', description: 'People on site at once, 1 or more' }, manDays: { type: ['number', 'null'], description: 'Total labor days for the whole job (3 people for 8 days = 24). null if the estimate gives no basis.' },
    estimatedHours: { type: ['number', 'null'], description: 'Hours per day only if the work is clearly part-day; otherwise null' }, requiredSkills: { type: 'array', items: { type: 'string' }, description: 'Only names from the allowed list' },
    basis: { type: 'string', description: 'One or two plain sentences: which lines the numbers came from, and what is a guess' }, confidence: { type: 'string', enum: ['low', 'medium', 'high'] } }, required: ['crewNeeded', 'requiredSkills', 'basis', 'confidence'] } };
  const system = 'You help a steel and metal-roofing contractor plan a job from its priced estimate. Reply only by calling the propose_schedule tool. Use only what the estimate says. Labor lines such as "Estimated days - QTY 35" or per-day rates are the best basis for man-days: man-days is days times people. Never invent a number the estimate does not support: use null for manDays when there is no basis and say so. Pick requiredSkills only from the allowed list; choose the few that match the work lines, not every possible one.';
  const head = 'Bid: ' + b[0].name + (b[0].customer ? ' for ' + b[0].customer : '') + (b[0].city ? ', ' + b[0].city + (b[0].state ? ', ' + b[0].state : '') : '') + '.\nAllowed skillsets: ' + (skills.length ? skills.join('; ') : '(none defined)') + '.\n\nPriced estimate lines:\n' + txt;
  let out; try{ out = await ai.callApi(key, ai.modelName(), [{ type: 'text', text: head }], system, tool); }catch(x){ return res.status(502).json({ error: x.code || 'ai_failed', message: x.message || 'The AI could not answer. Try again.' }); }
  const sc = cleanSchedule({ crewNeeded: out.crewNeeded, estimatedHours: out.estimatedHours, manDays: out.manDays, requiredSkills: out.requiredSkills }, skills.length ? skills : undefined);
  const start = cur.schedule.plannedStart || ISO_D(b[0].start_date); let end = '';
  if(start && sc.manDays) end = addWorkdays(start, Math.max(1, Math.ceil(sc.manDays / sc.crewNeeded)) - 1);
  const sug = { crewNeeded: sc.crewNeeded, estimatedHours: sc.estimatedHours, manDays: sc.manDays, requiredSkills: sc.requiredSkills, plannedStart: start, plannedEnd: end, basis: String(out.basis || '').slice(0, 600), confidence: ['low', 'medium', 'high'].includes(out.confidence) ? out.confidence : 'low', at: Date.now() };
  await pool.query('INSERT INTO est_sow (bid_id, doc, complete, updated_at, updated_by) VALUES (?, ?, 0, ?, ?) ON DUPLICATE KEY UPDATE doc = VALUES(doc)', [id, JSON.stringify({ tasks: cur.tasks, schedule: cur.schedule, suggestion: sug }), Date.now(), req.user.name]);   // updated_at is left alone so an open Scope of Work page does not think someone else edited it
  res.json({ ok: true, suggestion: sug });
}));
// Scope tabs: a first pass at each scope's own General quantities (the Estimator reviews and edits every number afterwards).
// The Master's General is priced for the whole job. A scope sold alone has its own mobilizations, days and equipment, and some lines may not apply to it at all (quantity 0).
router.post('/bids/:id/estimate/scope-quantities', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, key = process.env.ANTHROPIC_API_KEY; if(!key) return res.status(503).json({ error: 'ai_not_configured', message: 'The AI key is not set up on the server yet.' });
  const [b] = await pool.query('SELECT name, customer, city, state FROM est_bids WHERE id = ?', [id]); if(!b.length) return res.status(404).json({ error: 'not_found' });
  const body = req.body || {}, str = (v, n) => String(v == null ? '' : v).slice(0, n), num = v => Math.round((Number(v) || 0) * 100) / 100;
  const scopes = (Array.isArray(body.scopes) ? body.scopes : []).slice(0, 6).map(sc => ({ scope: str(sc.scope, 80),
    lines: (Array.isArray(sc.lines) ? sc.lines : []).slice(0, 40).map(l => ({ title: str(l.title, 200), amount: num(l.amount), rows: (Array.isArray(l.rows) ? l.rows : []).slice(0, 12).map(t => str(t, 240)) })),
    rows: (Array.isArray(sc.rows) ? sc.rows : []).slice(0, 40).map(r => ({ id: str(r.id, 60), text: str(r.text, 300), qty: Math.max(0, Math.round(Number(r.qty) || 0)), price: num(r.price) })).filter(r => r.id) })).filter(sc => sc.scope && sc.rows.length);
  if(!scopes.length) return res.status(400).json({ error: 'nothing_to_do', message: 'No scope has catalog General rows to size.' });
  const master = (Array.isArray(body.master) ? body.master : []).slice(0, 40).map(r => ({ text: str(r.text, 300), qty: Math.max(0, Math.round(Number(r.qty) || 0)), price: num(r.price) }));
  const ai = require('../lib/estimatorAi');
  const tool = { name: 'propose_scope_quantities', description: 'Propose the General quantities for each scope priced on its own.', input_schema: { type: 'object', properties: {
    scopes: { type: 'array', items: { type: 'object', properties: { scope: { type: 'string' }, summary: { type: 'string', description: 'One or two plain sentences: what drove this scope\'s numbers and what is a guess' },
      rows: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', description: 'The row id exactly as given' }, qty: { type: 'integer', minimum: 0, description: 'Quantity for this scope alone. 0 when the line does not apply to this scope.' }, why: { type: 'string', description: 'A few words' } }, required: ['id', 'qty'] } } }, required: ['scope', 'rows'] } } }, required: ['scopes'] } };
  const system = 'You help the estimator at a steel and metal-roofing contractor price part of a job on its own. A customer may hire the company for the whole job (the Master price) or for only one scope, so each scope needs its own General quantities. Reply only by calling the propose_scope_quantities tool. '
    + 'Use only the rows given and only their ids; never invent rows. Quantities are whole numbers. Guidance: a scope sold alone needs its own mobilization (normally 1 per scope, even if the Master has fewer), its own transport/equipment for the work it contains, administrative and insurance lines once, and labor days sized to that scope\'s own work lines compared with the others (together the scopes usually take a bit more labor than the Master, because combined work shares crew time). '
    + 'Use 0 only when a line truly does not apply to that scope (for example fuel or lodging for a local roofing-only scope when the Master needs it only for steel). The estimator reviews every number afterwards, so give your best honest first pass and say in the summary what is a guess.';
  const lineTxt = sc => sc.lines.map(l => '  - ' + l.title + ' ($' + l.amount.toFixed(2) + ')' + (l.rows.length ? ': ' + l.rows.slice(0, 6).join(' | ') : '')).join('\n') || '  (no lines)';
  const head = 'Bid: ' + b[0].name + (b[0].customer ? ' for ' + b[0].customer : '') + (b[0].city ? ', ' + b[0].city + (b[0].state ? ', ' + b[0].state : '') : '') + '.\n' + (body.reading ? 'What the AI read from the bid documents: ' + str(body.reading, 1500) + '\n' : '')
    + '\nMASTER General (priced for the whole job):\n' + (master.map(r => '  - ' + r.text + ' (qty ' + r.qty + ' x $' + r.price + ')').join('\n') || '  (none)')
    + '\n\n' + scopes.map(sc => 'SCOPE ' + sc.scope + '\nIts own work lines:\n' + lineTxt(sc) + '\nGeneral rows to size for this scope alone (id | text | qty now | unit price):\n' + sc.rows.map(r => '  ' + r.id + ' | ' + r.text + ' | ' + r.qty + ' | $' + r.price).join('\n')).join('\n\n');
  let out; try{ out = await ai.callApi(key, ai.modelName(), [{ type: 'text', text: head }], system, tool); }catch(x){ return res.status(502).json({ error: x.code || 'ai_failed', message: x.message || 'The AI could not answer. Try again.' }); }
  const result = scopes.map(sc => { const o = (Array.isArray(out && out.scopes) ? out.scopes : []).find(z => z && z.scope === sc.scope) || {}, ok = new Set(sc.rows.map(r => r.id));
    return { scope: sc.scope, summary: str(o.summary, 500), rows: (Array.isArray(o.rows) ? o.rows : []).filter(r => r && ok.has(String(r.id))).map(r => ({ id: String(r.id), qty: Math.max(0, Math.min(999, Math.round(Number(r.qty) || 0))), why: str(r.why, 160) })) }; });
  await history(id, req.user, 'estimate', { what: ['The AI proposed General quantities for ' + scopes.map(z => z.scope).join(', ') + ' (to be reviewed)'] });
  res.json({ ok: true, scopes: result });
}));
router.put('/bids/:id/sow', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, body = req.body || {};
  const [b] = await pool.query('SELECT id, archived, status, project_id FROM est_bids WHERE id = ?', [id]);
  if(!b.length) return res.status(404).json({ error: 'not_found' });
  if(Number(b[0].archived)) return res.status(409).json({ error: 'archived' });
  if(b[0].project_id) return res.status(409).json({ error: 'handed_off', message: 'This bid was handed off. The PM owns the tasks now.' });
  if(b[0].status === 'Lost') return res.status(409).json({ error: 'lost_clone_instead' });
  if(!Array.isArray(body.tasks) || body.tasks.length > SOW_MAX) return res.status(400).json({ error: 'bad_sow' });
  const seen = new Set();
  const tasks = body.tasks.map((t, i) => {
    let tid = String((t && t.id) || '').replace(/[^\w-]/g, '').slice(0, 40); if(!tid || seen.has(tid)) tid = 'sw' + Date.now().toString(36) + i; seen.add(tid);
    const o = { id: tid, title: String((t && t.title) || '').trim().slice(0, 200), detail: String((t && t.detail) || '').trim().slice(0, 2000) };
    if(t && t.lineId){ o.lineId = String(t.lineId).slice(0, 60); o.lineSig = String(t.lineSig || '').slice(0, 300); }
    return o;
  }).filter(t => t.title);
  const complete = !!body.complete && tasks.length > 0;
  const cur = await readSow(id);
  if(complete){ const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [id]); let ed = null; try{ ed = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}   // marking complete confirms the tasks against the estimate as it is now
    const by = new Map(((ed && ed.lines) || []).map(l => [String(l.id || ''), l])); tasks.forEach(t => { const l = t.lineId && by.get(t.lineId); if(l) t.lineSig = lineSig(l); }); }
  const sched = cleanSchedule(body.schedule || cur.schedule);   // a skillset the PM renamed stays visible (flagged red on screen) until the Estimator removes it; hand-off leaves it off
  if(cur.updatedAt != null && body.updatedAt != null && Number(body.updatedAt) !== cur.updatedAt) return res.status(409).json({ error: 'changed_elsewhere' });
  const now = Date.now(), doc = JSON.stringify({ tasks, schedule: sched, suggestion: body.suggestion === null ? null : cur.suggestion });
  await pool.query('INSERT INTO est_sow (bid_id, doc, complete, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE doc = VALUES(doc), complete = VALUES(complete), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)', [id, doc, complete ? 1 : 0, now, req.user.name]);
  const ot = new Map(cur.tasks.map(t => [t.id, t])), nt = new Map(tasks.map(t => [t.id, t])), what = [], q = t => '"' + String(t.title).slice(0, 60) + '"';
  for(const [k, t] of nt){ const o = ot.get(k); if(!o) what.push('Added task ' + q(t)); else{ if(o.title !== t.title) what.push('Renamed task ' + q(o) + ' to ' + q(t)); if(o.detail !== t.detail) what.push('Changed the detail of task ' + q(t)); } }
  for(const [k, t] of ot) if(!nt.has(k)) what.push('Removed task ' + q(t));
  if(!what.length && cur.tasks.map(t => t.id).join() !== tasks.map(t => t.id).join()) what.push('Reordered tasks');
  { const a = cur.schedule, c = sched; for(const k of ['crewNeeded', 'estimatedHours', 'manDays', 'plannedStart', 'plannedEnd']) if(String(a[k] == null ? '' : a[k]) !== String(c[k] == null ? '' : c[k])) what.push('Schedule: ' + k + ' ' + (a[k] == null || a[k] === '' ? '(blank)' : a[k]) + ' to ' + (c[k] == null || c[k] === '' ? '(blank)' : c[k])); if(a.requiredSkills.join('|') !== c.requiredSkills.join('|')) what.push('Schedule: skillsets changed'); }
  { const [bd] = await pool.query('SELECT start_date, end_date FROM est_bids WHERE id = ?', [id]);   // planned dates are the bid's dates: keep Overview & Files in step
    if(bd.length && ((bd[0].start_date || '') !== sched.plannedStart || (bd[0].end_date || '') !== sched.plannedEnd)) await pool.query('UPDATE est_bids SET start_date = ?, end_date = ?, updated_at = ? WHERE id = ?', [sched.plannedStart || null, sched.plannedEnd || null, now, id]); }
  const flip = complete !== cur.complete;
  if(what.length || flip) await history(id, req.user, flip ? (complete ? 'sow_complete' : 'sow_reopened') : 'sow', { what: what.slice(0, 25), more: what.length > 25 ? what.length - 25 : undefined, tasks: tasks.length });
  await audit(req.user, 'estimator.sow_save', 'bid', id, { tasks: tasks.length, complete }, req.ip);
  res.json({ ok: true, updatedAt: now, tasks, complete, schedule: sched, drift: await sowDrift(id, tasks) });
}));

// ---------- Estimator AI: draft the estimate from the bid's email and documents ----------
// A draft takes a few minutes, so it runs as a background job (a row in est_ai_runs) that the screen polls. Nothing is put into the estimate here:
// the screen loads the finished draft for the Estimator to review. A run that is still "running" after 15 minutes is treated as failed.
const AI_STALE_MS = 15 * 60 * 1000;
const runShape = (r, withResult) => {
  let res = null; if(r.result){ try{ res = JSON.parse(r.result); }catch(e){} }
  return { id: Number(r.id), status: r.status, stage: r.stage || '', startedAt: Number(r.started_at), finishedAt: r.finished_at ? Number(r.finished_at) : null, startedBy: r.started_by_name || '', model: r.model || '',
    error: r.error_code ? { code: r.error_code, message: r.error_msg || '' } : null, files: res ? res.files : [], skipped: res ? res.skipped : [], draft: withResult && res ? res.draft : undefined };
};
async function latestRun(bidId){
  const [r] = await pool.query('SELECT * FROM est_ai_runs WHERE bid_id = ? ORDER BY id DESC LIMIT 1', [bidId]); const run = r[0]; if(!run) return null;
  if(run.status === 'running' && Date.now() - Number(run.started_at) > AI_STALE_MS){
    await pool.query("UPDATE est_ai_runs SET status = 'failed', finished_at = ?, error_code = 'timed_out', error_msg = ? WHERE id = ? AND status = 'running'", [Date.now(), 'The draft took too long and was stopped. Try again.', run.id]);
    run.status = 'failed'; run.error_code = 'timed_out'; run.error_msg = 'The draft took too long and was stopped. Try again.'; run.finished_at = Date.now();
  }
  return run;
}
const AI_MSG = { ai_not_configured: 'The Estimator AI isn\'t available right now. Please let Rob know.', no_documents: 'There is nothing the AI can read yet. Add the GC email and the plan set (PDF) to the bid\'s files.', ai_too_long: 'The draft was too long for one pass. Try with fewer documents.', ai_bad_answer: 'The AI answer could not be read. Try again.' };
async function runAiJob(runId, bidId, user){
  try{
    const out = await estAi.draftForBid(bidId, stage => pool.query('UPDATE est_ai_runs SET stage = ? WHERE id = ?', [stage, runId]).catch(() => {}));
    await pool.query("UPDATE est_ai_runs SET status = 'done', stage = NULL, finished_at = ?, model = ?, result = ? WHERE id = ?", [Date.now(), out.model, JSON.stringify({ draft: out.draft, files: out.files, skipped: out.skipped }), runId]);
    await history(bidId, user, 'ai_draft', { lines: out.draft.lines.length, files: out.files.length, skipped: out.skipped.length });
    await audit(user, 'estimator.ai_draft', 'bid', bidId, { run: runId, lines: out.draft.lines.length, model: out.model }, null);
  }catch(e){
    const code = e.code || (e.status === 401 ? 'ai_key_rejected' : e.status === 404 ? 'ai_model_not_found' : e.status === 429 ? 'ai_busy' : e.status === 413 ? 'ai_too_big' : 'ai_failed');
    const msg = AI_MSG[code] || (code === 'ai_key_rejected' ? 'The Estimator AI isn\'t available right now. Please let Rob know.' : code === 'ai_model_not_found' ? 'The Estimator AI isn\'t available right now. Please let Rob know.' : code === 'ai_busy' ? 'The AI service is busy. Try again in a minute.' : code === 'ai_too_big' ? 'The documents together are too large for the AI. Try with fewer or smaller files.' : 'The AI could not finish this one. Please try again, and let Rob know if it keeps happening.');
    console.error('[estimator-ai]', code, e.message);
    await pool.query("UPDATE est_ai_runs SET status = 'failed', stage = NULL, finished_at = ?, error_code = ?, error_msg = ? WHERE id = ?", [Date.now(), code, (msg + ' Please take a screenshot of this and send it to Rob. (Code ' + code + ', run ' + runId + ')').slice(0, 500), runId]).catch(() => {});
  }
}
router.post('/bids/:id/ai-draft', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const [b] = await pool.query('SELECT id, archived, status FROM est_bids WHERE id = ?', [id]); if(!b.length) return res.status(404).json({ error: 'not_found' });
  if(Number(b[0].archived)) return res.status(409).json({ error: 'archived' });
  if(b[0].status === 'Lost') return res.status(409).json({ error: 'lost_clone_instead' });
  if(!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'ai_not_configured', message: AI_MSG.ai_not_configured });
  const cur = await latestRun(id); if(cur && cur.status === 'running') return res.json({ run: runShape(cur, false), already: true });
  const [ins] = await pool.query('INSERT INTO est_ai_runs (bid_id, status, stage, started_by, started_by_name, started_at) VALUES (?, ?, ?, ?, ?, ?)', [id, 'running', 'Starting', req.user.id, req.user.name, Date.now()]);
  runAiJob(ins.insertId, id, req.user);   // background: not awaited
  const [r] = await pool.query('SELECT * FROM est_ai_runs WHERE id = ?', [ins.insertId]);
  res.json({ run: runShape(r[0], false) });
}));
router.get('/bids/:id/ai-draft', R, wrap(async (req, res) => {
  const run = await latestRun(Number(req.params.id) || 0);
  res.json({ configured: !!process.env.ANTHROPIC_API_KEY, run: run ? runShape(run, run.status === 'done') : null });
}));

// ---------- Estimator AI: answers to its questions, and the Builder's review of what the Estimator keeps doing ----------
// One round: the Estimator answers (up to 5), the AI adjusts the unreviewed AI lines once. Answers are logged quietly for the Builder's AI Review page.
router.post('/bids/:id/ai-adjust', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, b = req.body || {};
  const [r] = await pool.query('SELECT id, archived FROM est_bids WHERE id = ?', [id]); if(!r.length) return res.status(404).json({ error: 'not_found' });
  if(Number(r[0].archived)) return res.status(409).json({ error: 'archived' });
  const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, estAi.MAX_Q).map(a => ({ q: String(a && a.q || '').slice(0, 500), a: String(a && a.a || '').slice(0, 700), topic: String(a && a.topic || '').slice(0, 80), skipped: !!(a && a.skipped) || !String(a && a.a || '').trim() })).filter(a => a.q);
  if(!answers.length) return res.status(400).json({ error: 'no_answers' });
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 150);
  await aiLearn.recordAnswers(id, req.user, answers).catch(e => console.error('[ai-learn]', e.message));
  if(!lines.length || answers.every(a => a.skipped)) return res.json({ lines, changes: [] });
  if(!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'ai_not_configured', message: AI_MSG.ai_not_configured });
  try{ const out = await estAi.adjustWithAnswers(id, lines, answers); res.json({ lines: out.lines, changes: out.changes }); }
  catch(e){ console.error('[estimator-ai] adjust', e.message); res.status(502).json({ error: 'ai_failed', message: 'The AI could not apply the answers just now. Your draft is unchanged.' }); }
}));

const builderOnly = (req, res, next) => isBuilderUser(req.user) ? next() : res.status(403).json({ error: 'forbidden' });
const RULE_SHAPE = r => ({ id: r.id, scope: r.scope, customer: r.customer || '', text: r.text, topic: r.topic || '', response: r.response || '', active: !!Number(r.active), createdBy: r.created_by || '', createdAt: Number(r.created_at) });
// Older estimates that look like pieces of one project (split bids). Review only: confirming a set changes no bid; a later step will merge confirmed sets.
const legacySets = require('../lib/legacySets');
const ensureSets = () => legacySets.ensure(pool);
router.get('/legacy-sets', R, builderOnly, wrap(async (req, res) => {
  await ensureSets();
  const sets = require('../data/legacy-sets.json'), nums = [...new Set(sets.flatMap(x => x.members))];
  const [rows] = await pool.query(`SELECT id, legacy_number, name, amount, status, bid_submitted, city, state, customer, project_code, notes FROM est_bids WHERE legacy_number IN (${nums.map(() => '?').join(',')})`, nums);
  const by = new Map(rows.map(r => [String(r.legacy_number), r]));
  const [dec] = await pool.query('SELECT * FROM est_legacy_sets'); const dm = new Map(dec.map(d => [d.set_key, d]));
  const out = [];
  for(const x of sets){
    const d = dm.get(x.key), keep = d && d.members ? JSON.parse(d.members) : null;
    const mem = x.members.map(n => by.get(n)).filter(Boolean).map(r => ({ id: Number(r.id), legacy: String(r.legacy_number), code: r.project_code || '', name: r.name, amount: Number(r.amount), status: r.status, submitted: r.bid_submitted || '', scope: (/Scope:\s*([^.\n]+)/.exec(r.notes || '') || [, ''])[1].trim(), included: keep ? keep.includes(String(r.legacy_number)) : true }));
    if(mem.length < 2) continue;
    const r0 = by.get(x.members.find(n => by.has(n)));
    out.push({ key: x.key, strong: x.strong, mixed: x.mixed, reasons: x.reasons, city: r0.city || '', state: r0.state || '', customer: r0.customer || '', decision: d ? d.status : 'open', members: mem });
  }
  res.json({ sets: out });
}));
// Preview (dryRun) or do the merge for every set that is not marked "not related". Everything can be undone set by set.
router.post('/legacy-sets/merge', W, builderOnly, wrap(async (req, res) => {
  const p = await legacySets.plan(pool, Array.isArray(req.body && req.body.keys) ? req.body.keys.map(String).slice(0, 500) : null);
  const preview = { sets: p.merge.length, bids: p.merge.reduce((t, m) => t + m.members.length, 0), hidden: p.merge.reduce((t, m) => t + m.members.length - 1, 0), skipped: p.skipped.length, skippedWhy: p.skipped.reduce((o, x) => { o[x.reason] = (o[x.reason] || 0) + 1; return o; }, {}) };
  if(req.body && req.body.dryRun) return res.json({ dryRun: true, ...preview });
  const r = await legacySets.apply(pool, req.user, p); try{ r.splitsTagged = (await legacySets.tagSplits(pool, false)).tagged; await legacySets.rebuildSplitPdfs(pool, req.user, false); }catch(e){ console.error('[tag-splits]', e.message); }
  await audit(req.user, 'legacy_set.merge', 'bid', 0, { sets: r.sets, files: r.filesLinked }, req.ip);
  res.json({ ok: true, ...preview, ...r });
}));
router.post('/legacy-sets/:key/undo', W, builderOnly, wrap(async (req, res) => {
  const r = await legacySets.undo(pool, req.user, String(req.params.key).slice(0, 20));
  if(!r.ok) return res.status(404).json(r);
  await audit(req.user, 'legacy_set.undo', 'bid', 0, { key: req.params.key }, req.ip); res.json(r);
}));
// ---- Won / Lost by section (v10.25) ----
// A master estimate with several sections (scopes) can be won in parts: each section is Open, Won or Lost.
// The bid's own status follows: any section Won -> Won (only the won sections are counted, in amount), every section Lost -> Lost.
// A section that is not decided stays Open. Nothing is deleted; the full amount is kept in full_amount so every change can be undone.
const scopeRows = async id => { const [r] = await pool.query('SELECT scope, status, decided_on FROM est_scope_status WHERE bid_id = ?', [id]); return new Map(r.map(x => [x.scope, x])); };
async function scopeView(id){
  const [b] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [id]); if(!b.length) return null;
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [id]); let doc = null; try{ doc = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}
  const st = await scopeRows(id); let br = doc && Array.isArray(doc.lines) ? handoff.scopeBreak(doc) : [], labels = {};
  // an older (legacy) project made of merged estimates: the results are asked per ESTIMATE (#2245, #2246 ...), not per section inside them
  if(b[0].legacy_number){ try{ const [mg] = await pool.query('SELECT members FROM est_legacy_merges WHERE master_id = ?', [id]); const mem = mg.length ? JSON.parse(mg[0].members) : [];
    if(mem.length > 1){ br = mem.map(x => { labels['est:' + x.legacy] = '#' + x.legacy + (x.scope ? ' ' + x.scope : ''); return { scope: 'est:' + x.legacy, subtotal: Number(x.amount) || 0, tax: 0, total: Number(x.amount) || 0 }; }); } }catch(e){} }
  const sections = br.map(x => ({ scope: x.scope, label: labels[x.scope] || x.scope, subtotal: x.subtotal, tax: x.tax, total: x.total, status: (st.get(x.scope) || {}).status || 'Open', decidedOn: (st.get(x.scope) || {}).decided_on || '' }));
  return { bid: b[0], sections, master: doc && Array.isArray(doc.lines) ? handoff.pricing(doc).master.total : 0 };
}
router.get('/bids/:id/scopes', R, wrap(async (req, res) => {
  const v = await scopeView(Number(req.params.id) || 0); if(!v) return res.status(404).json({ error: 'not_found' });
  const full = Number(v.bid.full_amount) || Number(v.bid.amount) || 0, won = v.sections.filter(s => s.status === 'Won');
  res.json({ sections: v.sections, master: v.master, fullAmount: full, countedAmount: Number(v.bid.amount) || 0, partial: won.length > 0 && won.length < v.sections.length, projectId: v.bid.project_id || null });
}));
router.post('/bids/:id/scopes', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, v = await scopeView(id); if(!v) return res.status(404).json({ error: 'not_found' });
  const cur = v.bid, body = req.body || {};
  if(v.sections.length < 2) return res.status(409).json({ error: 'one_section', message: 'This estimate has one section, so use the bid status.' });
  if(cur.project_id) return res.status(409).json({ error: 'handed_off', message: 'Already handed off to the Project Manager; the results can no longer be changed here.' });
  if(!['Legacy', 'Bidding', 'Won', 'Lost'].includes(cur.status)) return res.status(409).json({ error: 'not_submitted', message: 'Submit the bid first; results are set after it goes out.' });
  const OK = ['Open', 'Won', 'Lost'], names = v.sections.map(s => s.scope), want = {};
  if(OK.includes(body.all)) names.forEach(n => want[n] = body.all);
  if(body.sections && typeof body.sections === 'object') Object.entries(body.sections).forEach(([k, val]) => { if(names.includes(k) && OK.includes(val)) want[k] = val; });
  if(!Object.keys(want).length) return res.status(400).json({ error: 'nothing_to_set' });
  const now = Date.now(), day = today(), before = Object.fromEntries(v.sections.map(s => [s.scope, s.status]));
  for(const [k, val] of Object.entries(want)){
    if(val === 'Open') await pool.query('DELETE FROM est_scope_status WHERE bid_id = ? AND scope = ?', [id, k]);
    else await pool.query('INSERT INTO est_scope_status (bid_id, scope, status, decided_on, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), decided_on = VALUES(decided_on), set_by = VALUES(set_by), set_at = VALUES(set_at)',
      [id, k, val, (cur.decided_on && before[k] === val) ? cur.decided_on : day, req.user.name, now]);
  }
  const st = await scopeRows(id), stat = n => (st.get(n) || {}).status || 'Open', wonN = names.filter(n => stat(n) === 'Won'), lostN = names.filter(n => stat(n) === 'Lost');
  const full = Number(cur.full_amount) || Number(cur.amount) || 0, allSub = v.sections.reduce((a, s) => a + s.subtotal, 0), wonSub = v.sections.filter(s => stat(s.scope) === 'Won').reduce((a, s) => a + s.total, 0);   // by parts: the sum of the won scopes' own prices
  const next = {}; let status = cur.status, amount = full;
  if(wonN.length){ status = 'Won'; amount = wonN.length === names.length || !allSub ? (v.master || full) : Math.round(wonSub * 100) / 100; }   // every scope won = the whole job at the Master price
  else if(lostN.length === names.length) status = 'Lost';
  else if(cur.status === 'Won' || cur.status === 'Lost') status = cur.legacy_number ? 'Legacy' : 'Bidding';   // everything was put back to Open
  if(status !== cur.status){ next.status = status; const m = { bid_submitted: cur.bid_submitted, decided_on: cur.decided_on }; if(status === 'Legacy' || status === 'Bidding'){ next.decided_on = null; } else { if(!m.decided_on) m.decided_on = cur.bid_submitted && cur.status === 'Legacy' ? cur.bid_submitted : day; next.decided_on = m.decided_on; } }
  if(Math.abs(amount - (Number(cur.amount) || 0)) > 0.004){ next.amount = amount; }
  if(!Number(cur.full_amount) && wonN.length && wonN.length < names.length) next.full_amount = full;
  if(wonN.length === names.length || !wonN.length) next.full_amount = null;
  next.updated_at = now;
  const cols = Object.keys(next); await pool.query('UPDATE est_bids SET ' + cols.map(c => c + ' = ?').join(', ') + ' WHERE id = ?', cols.map(c => next[c]).concat([id]));
  await history(id, req.user, 'sections', { sections: want, before, status: status !== cur.status ? { from: cur.status, to: status } : undefined, amount: next.amount !== undefined ? { from: Number(cur.amount) || 0, to: next.amount } : undefined });
  await audit(req.user, 'bid.sections', 'bid', id, { sections: want }, req.ip);
  const nv = await scopeView(id); const [fb] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [id]);
  res.json({ ok: true, bid: shape(fb[0]), sections: nv.sections, partial: wonN.length > 0 && wonN.length < names.length });
}));

const pieceClean = raw => {
  const num = v => Math.round((Number(v) || 0) * 100) / 100;
  const cleanLn = ls => (Array.isArray(ls) ? ls : []).slice(0, 400).map(l => ({ title: String(l.title || '').slice(0, 400), amount: num(l.amount), rows: (Array.isArray(l.rows) ? l.rows : []).slice(0, 400).map(r => ({ text: String(r.text || '').slice(0, 1200), head: !!r.head, catalogId: r.catalogId || undefined, qty: r.qty })) }));
  const piece = { number: String(raw.number || '').slice(0, 60), label: String(raw.label || '').slice(0, 80), date: String(raw.date || '').slice(0, 10), preparedFor: raw.preparedFor && typeof raw.preparedFor === 'object' ? { name: String(raw.preparedFor.name || '').slice(0, 120), lines: (Array.isArray(raw.preparedFor.lines) ? raw.preparedFor.lines : []).slice(0, 8).map(x => String(x).slice(0, 120)) } : {},
      notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(0, 60).map(x => String(x).slice(0, 600)), sub: num(raw.sub), tax: num(raw.tax), total: num(raw.total),
      groups: (Array.isArray(raw.groups) ? raw.groups : []).slice(0, 12).map(g => ({ scope: String(g.scope || '').slice(0, 80), sub: num(g.sub), tax: num(g.tax), total: num(g.total), lines: cleanLn(g.lines) })) };
    if(raw.general && typeof raw.general === 'object') piece.general = { amount: num(raw.general.amount), lines: cleanLn(raw.general.lines) };   // General: its own block on every estimate file
  return piece;
};
// One estimate as a clean PDF (no browser date / file-name stamps), for the Download PDF button in the print preview. Nothing is stored.
router.post('/bids/:id/estimate-pdf', R, wrap(async (req, res) => {
  const raw = req.body && req.body.piece; if(!raw || typeof raw !== 'object') return res.status(400).json({ error: 'no_piece' });
  const buf = await require('../lib/estimatePdf').render(pieceClean(raw));
  res.set('Content-Type', 'application/pdf'); res.send(buf);
}));
// Split Export: each piece of a split estimate is filed in the bid's Media & Documents under "Splits" as a real PDF (nothing is deleted; same file twice is filed once).
router.post('/bids/:id/split-pdfs', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, [b] = await pool.query('SELECT id, name FROM est_bids WHERE id = ?', [id]); if(!b.length) return res.status(404).json({ error: 'not_found' });
  const pcs = Array.isArray(req.body && req.body.pieces) ? req.body.pieces.slice(0, 12) : []; if(!pcs.length) return res.status(400).json({ error: 'no_pieces' });
  const fsx = require('fs'), pathx = require('path'), cryptox = require('crypto'), pdf = require('../lib/estimatePdf');
  const DIR = process.env.FILES_DIR || pathx.join(__dirname, '..', 'data', 'files'); await fsx.promises.mkdir(DIR, { recursive: true });
  const num = v => Math.round((Number(v) || 0) * 100) / 100, out = [];
  for(const raw of pcs){
    const piece = pieceClean(raw);
    const buf = await pdf.render(piece), sha = cryptox.createHash('sha256').update(buf).digest('hex');
    const nm = ('Estimate ' + (piece.number || 'draft') + (piece.label && !/_MASTER$/.test(piece.number) ? ' - ' + piece.label : '') + '.pdf').replace(/[\\/\0]/g, '_').replace(/[^\w.\- ()&,#+]/g, '_').slice(0, 180);
    const [dup] = await pool.query("SELECT id FROM media_files WHERE entity_type = 'bid' AND entity_id = ? AND sha256 = ? AND hidden = 0", [String(id), sha]); if(dup.length){ out.push({ name: nm, id: Number(dup[0].id), existing: true }); continue; }
    const stored = Date.now().toString(36) + '-' + cryptox.randomBytes(8).toString('hex') + '.pdf'; await fsx.promises.writeFile(pathx.join(DIR, stored), buf, { flag: 'wx' });
    const u = req.user, [r] = await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      ['bid', String(id), nm, stored, 'application/pdf', buf.length, sha, 'Splits', ('Split Export ' + (piece.date || today())).slice(0, 500), u.id, u.name, u.username || null, Date.now()]);
    out.push({ name: nm, id: Number(r.insertId) });
  }
  await audit(req.user, 'bid.split_pdfs', 'bid', id, { files: out.length }, req.ip);
  res.json({ ok: true, files: out });
}));

router.get('/bids/:id/pieces', R, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0; await ensureSets();
  const [me] = await pool.query('SELECT id, merged_into FROM est_bids WHERE id = ?', [id]); if(!me.length) return res.status(404).json({ error: 'not_found' });
  const master = me[0].merged_into ? Number(me[0].merged_into) : id;
  const [rows] = await pool.query('SELECT id, name, legacy_number, project_code, amount, status, bid_submitted, notes FROM est_bids WHERE id = ? OR merged_into = ? ORDER BY CAST(legacy_number AS UNSIGNED), id', [master, master]);
  const [mg] = await pool.query('SELECT members FROM est_legacy_merges WHERE master_id = ?', [master]); const own = new Map(); try{ (mg[0] ? JSON.parse(mg[0].members) : []).forEach(x => own.set(Number(x.id), Number(x.amount))); }catch(e){}
  const pcs = rows.length > 1 ? rows.map(r => ({ id: Number(r.id), name: r.name, legacy: r.legacy_number || '', code: r.project_code || '', amount: own.has(Number(r.id)) ? own.get(Number(r.id)) : Number(r.amount), status: r.status, submitted: r.bid_submitted || '', scope: legacySets.scopeOf(r.notes), isMaster: Number(r.id) === master })) : [];
  res.json({ master, total: Math.round(pcs.reduce((t, x) => t + x.amount, 0) * 100) / 100, pieces: pcs });
}));
router.post('/legacy-sets/:key', W, builderOnly, wrap(async (req, res) => {
  await ensureSets();
  const key = String(req.params.key).slice(0, 20), st = String(req.body && req.body.status || ''), mem = Array.isArray(req.body && req.body.members) ? req.body.members.map(String).slice(0, 20) : null;
  if(!['confirmed', 'rejected', 'open'].includes(st)) return res.status(400).json({ error: 'bad_status' });
  if(!require('../data/legacy-sets.json').some(x => x.key === key)) return res.status(404).json({ error: 'unknown_set' });
  await pool.query('INSERT INTO est_legacy_sets (set_key, status, members, decided_by, decided_at) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), members = VALUES(members), decided_by = VALUES(decided_by), decided_at = VALUES(decided_at)', [key, st, mem ? JSON.stringify(mem) : null, req.user.name, Date.now()]);
  await audit(req.user, 'legacy_set.' + st, 'bid', 0, { key, members: mem }, req.ip);
  res.json({ ok: true });
}));

router.get('/ai-review', R, builderOnly, wrap(async (req, res) => {
  const { getSetting } = require('../lib/schema');
  const [rows] = await pool.query('SELECT * FROM est_ai_learn ORDER BY id DESC LIMIT 5000');
  let dismissed = []; try{ dismissed = JSON.parse(await getSetting('ai_review_dismissed', '[]')) || []; }catch(e){}
  const [rules] = await pool.query('SELECT * FROM est_ai_rules ORDER BY active DESC, id DESC');
  res.json({ patterns: aiLearn.buildPatterns(rows, dismissed), rules: rules.map(RULE_SHAPE), totalLogged: rows.length });
}));
router.post('/ai-review/rules', W, builderOnly, wrap(async (req, res) => {
  const b = req.body || {}, text = String(b.text || '').trim().slice(0, 700); if(!text) return res.status(400).json({ error: 'text_required' });
  const scope = b.scope === 'customer' ? 'customer' : 'all', customer = scope === 'customer' ? String(b.customer || '').trim().slice(0, 200) : null;
  if(scope === 'customer' && !customer) return res.status(400).json({ error: 'customer_required' });
  const now = Date.now();
  const [ins] = await pool.query('INSERT INTO est_ai_rules (scope, customer, text, topic, response, from_key, active, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [scope, customer, text, String(b.topic || '').slice(0, 80), String(b.response || '').slice(0, 4000), String(b.fromKey || '').slice(0, 120), req.user.name, now, now]);
  if(b.fromKey) await dismissPattern(String(b.fromKey));
  await audit(req.user, 'ai.rule.create', 'ai_rule', ins.insertId, { scope, customer, text }, req.ip);
  const [r] = await pool.query('SELECT * FROM est_ai_rules WHERE id = ?', [ins.insertId]); res.json({ rule: RULE_SHAPE(r[0]) });
}));
router.patch('/ai-review/rules/:id', W, builderOnly, wrap(async (req, res) => {
  const b = req.body || {}, id = Number(req.params.id) || 0, set = [], vals = [];
  if(b.text !== undefined){ const t = String(b.text).trim().slice(0, 700); if(!t) return res.status(400).json({ error: 'text_required' }); set.push('text = ?'); vals.push(t); }
  if(b.active !== undefined){ set.push('active = ?'); vals.push(b.active ? 1 : 0); }
  if(!set.length) return res.status(400).json({ error: 'nothing_to_change' });
  set.push('updated_at = ?'); vals.push(Date.now());
  const [u] = await pool.query('UPDATE est_ai_rules SET ' + set.join(', ') + ' WHERE id = ?', vals.concat([id])); if(!u.affectedRows) return res.status(404).json({ error: 'not_found' });
  await audit(req.user, 'ai.rule.update', 'ai_rule', id, b, req.ip);
  const [r] = await pool.query('SELECT * FROM est_ai_rules WHERE id = ?', [id]); res.json({ rule: RULE_SHAPE(r[0]) });
}));
router.delete('/ai-review/rules/:id', W, builderOnly, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0; await pool.query('DELETE FROM est_ai_rules WHERE id = ?', [id]);
  await audit(req.user, 'ai.rule.delete', 'ai_rule', id, {}, req.ip); res.json({ ok: true });
}));
async function dismissPattern(key){
  const { getSetting, setSetting } = require('../lib/schema');
  let d = []; try{ d = JSON.parse(await getSetting('ai_review_dismissed', '[]')) || []; }catch(e){}
  if(!d.includes(key)) d.push(key); await setSetting('ai_review_dismissed', JSON.stringify(d.slice(-500)));
}
router.post('/ai-review/dismiss', W, builderOnly, wrap(async (req, res) => {
  const key = String((req.body || {}).key || '').slice(0, 120); if(!key) return res.status(400).json({ error: 'key_required' });
  await dismissPattern(key); res.json({ ok: true });
}));

// ---------- Demo data (Builder only): sample bids and catalog items so people can click around before real jobs are in ----------
// Every demo bid is named "DEMO · ..." and every demo catalog item has a source starting "DEMO ·". Loading twice is refused. "Archive" tucks the demo bids away
// (archived, nothing deleted) and retires the demo catalog items. Demo bids are ordinary bids otherwise (they can be opened, edited, handed off, cloned).
const DEMO_PREFIX = 'DEMO · ';
const isBuilderUser = u => u && u.role_key === 'builder';
async function demoState(){
  const [b] = await pool.query("SELECT COUNT(*) AS n, SUM(archived = 0) AS live FROM est_bids WHERE name LIKE ?", [DEMO_PREFIX + '%']);
  const [c] = await pool.query("SELECT COUNT(*) AS n, SUM(active = 1) AS live FROM est_catalog WHERE source LIKE ?", ['DEMO ·%']);
  return { bids: Number(b[0].n), liveBids: Number(b[0].live || 0), items: Number(c[0].n), liveItems: Number(c[0].live || 0) };
}
// ---------- Fix project names (Builder only) ----------
// Every project name is made from Location / Store # / City / State plus the project code. Older projects (typed by hand, cloned before Location was copied, or only on the PM board) may differ.
// The list shows each one with what the standard name would be; the Builder confirms or edits the fields and applies. Nothing renames by itself.
const nmFields = (loc, store, city, state) => ({ locationName: String(loc || '').trim(), storeNumber: String(store || '').trim().replace(/^#\s*/, ''), city: String(city || '').trim(), state: normState(state) || String(state || '').trim() });
const nmCompose = (f, code) => composeName(f.locationName, f.storeNumber, f.city, f.state, code);
router.get('/names/audit', R, builderOnly, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM est_bids WHERE deleted_at IS NULL AND merged_into IS NULL' + (req.query.archived === '1' ? '' : ' AND archived = 0') + ' ORDER BY id DESC');   // the Archive (hundreds of imported bids) is left out unless asked for
  const board = ((await handoff.readBoard()).board.projects) || [], onBoard = new Map(board.map(p => [String(p.id), p]));
  const items = [];
  for(const r of rows){
    const cur = nmFields(r.location_name, r.store_number, r.city, r.state), g = projectName.parse(r.name);
    const prop = nmFields(cur.locationName || g.locationName, cur.storeNumber || g.storeNumber, cur.city || g.city, cur.state || g.state);
    const proj = r.project_id ? onBoard.get(String(r.project_id)) : null, std = nmCompose(prop, r.project_code);
    const bidOk = !!cur.locationName && r.name === nmCompose(cur, r.project_code), projOk = !proj || proj.name === r.name;
    items.push({ key: 'b' + r.id, kind: 'bid', id: Number(r.id), name: r.name, projectName: proj ? proj.name : null, code: r.project_code || '', status: r.status, archived: !!Number(r.archived), handedOff: !!r.project_id && !!proj, fields: prop, newName: std, ok: bidOk && projOk, simple: !!cur.locationName && !!std });
  }
  const linked = new Set(rows.map(r => String(r.project_id || '')).filter(Boolean));
  for(const p of board){
    if(linked.has(String(p.id))) continue;
    const g = projectName.parse(p.name), prop = nmFields(g.locationName, p.storeNumber || g.storeNumber, p.city || g.city, p.state || g.state), std = nmCompose(prop, p.code);
    items.push({ key: 'p' + p.id, kind: 'project', id: String(p.id), name: p.name || '', projectName: p.name || '', code: p.code || '', status: p.status || '', archived: false, handedOff: true, pmOnly: true, fields: prop, newName: std, ok: !!std && p.name === std, simple: false });
  }
  const seen = new Map(); items.forEach(i => { if(!i.archived){ const k = i.newName.toLowerCase(); seen.set(k, (seen.get(k) || 0) + 1); } });
  items.forEach(i => { i.dup = !i.archived && seen.get(i.newName.toLowerCase()) > 1; });
  res.json({ items, total: items.length, toFix: items.filter(i => !i.ok).length });
}));
router.post('/names/fix', W, builderOnly, wrap(async (req, res) => {
  const list = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 500) : [];
  const renames = {}, done = [], failed = [];
  for(const it of list){
    const f = nmFields(it.locationName, it.storeNumber, it.city, it.state);
    if(!nmCompose(f, 'X')){ failed.push({ key: it.key, why: 'Location name is needed' }); continue; }
    if(it.kind === 'project'){ const bp = (((await handoff.readBoard()).board.projects) || []).find(x => String(x.id) === String(it.id)); if(!bp){ failed.push({ key: it.key, why: 'not on the board' }); continue; } const nm0 = nmCompose(f, bp.code); renames[String(it.id)] = nm0; done.push({ key: it.key, name: nm0 }); continue; }
    const [r] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [Number(it.id)]);
    if(!r.length){ failed.push({ key: it.key, why: 'not found' }); continue; }
    const cur = r[0], nm = nmCompose(f, cur.project_code), next = { name: nm, location_name: f.locationName, store_number: f.storeNumber, city: f.city, state: f.state }, changes = {};
    for(const c of Object.keys(next)) if(String(next[c] == null ? '' : next[c]) !== String(cur[c] == null ? '' : cur[c])) changes[c] = { from: cur[c] == null ? null : cur[c], to: next[c] };
    if(Object.keys(changes).length){
      await pool.query('UPDATE est_bids SET name = ?, location_name = ?, store_number = ?, city = ?, state = ?, updated_at = ? WHERE id = ?', [nm, f.locationName, f.storeNumber, f.city, f.state, Date.now(), cur.id]);
      await history(cur.id, req.user, 'update', changes); await audit(req.user, 'bid.rename', 'bid', cur.id, changes, req.ip);
    }
    if(cur.project_id) renames[String(cur.project_id)] = nm;
    done.push({ key: it.key, name: nm });
  }
  let onBoard = 0; if(Object.keys(renames).length) onBoard = await handoff.renameProjects(renames, 'builder');
  res.json({ done, failed, projectsRenamed: onBoard });
}));

// ---------- Reassign work (Owner / Builder): move projects between PMs and bids between Estimators, one at a time or all at once ----------
// Money credit: a bid's credit follows its owner until hand-off, then stays with the Estimator who handed it off. A PM's project money follows the PM who has it now (credit for a closed-out project locks to the closer).
const activeEstimators = async () => (await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND u.role_key <> 'builder' AND u.id NOT IN (SELECT user_id FROM user_roles WHERE role_key = 'builder') AND (u.role_key = 'estimator' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'estimator')) ORDER BY u.name"))[0].map(x => ({ id: Number(x.id), name: x.name }));
router.get('/reassign/work', R, ownerOnly, wrap(async (req, res) => {
  const uid = Number(req.query.userId) || 0;   // 0 = the projects that have no Project Manager yet
  const board = (await handoff.readBoard()).board;
  const projects = (board.projects || []).filter(p => p && !p.closed && p.status !== 'Completed' && (uid ? Number(p.pmUserId) === uid : !p.pmUserId)).map(p => ({ id: String(p.id), code: p.code || '', name: p.name || '', status: p.status || '' }));
  const [bids] = uid ? await pool.query("SELECT id, name, status, amount, project_id, project_code FROM est_bids WHERE owner_id = ? AND deleted_at IS NULL AND merged_into IS NULL AND status IN ('Draft', 'Bidding', 'Won') ORDER BY id DESC", [uid]) : [[]];
  res.json({ projects, bids: bids.map(b => ({ id: Number(b.id), code: b.project_code || '', name: b.name, status: b.status, amount: Number(b.amount) || 0, handedOff: !!b.project_id })), pms: await activePms(), estimators: await activeEstimators() });
}));
router.post('/reassign', W, ownerOnly, wrap(async (req, res) => {
  const body = req.body || {}, pmT = await activePms(), esT = await activeEstimators();
  const pmBy = new Map(pmT.map(u => [String(u.id), u])), esBy = new Map(esT.map(u => [String(u.id), u]));
  const pmMap = {}, bad = [];
  for(const m of (Array.isArray(body.projects) ? body.projects : []).slice(0, 300)){ const t = pmBy.get(String(m.toUserId)); if(!t){ bad.push('project ' + m.id + ': not an active Project Manager'); continue; } pmMap[String(m.id)] = t; }
  const moved = Object.keys(pmMap).length ? await handoff.reassignProjects(pmMap, req.user.role_key === 'builder' ? 'builder' : 'owner') : [];
  for(const c of moved){
    await pool.query('INSERT INTO project_events (created_at, role, project_id, project_code, project_name, field, kind, old_value, new_value, user_id, user_name, user_username) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [Date.now(), req.user.role_key === 'builder' ? 'builder' : 'owner', c.id, c.code, String(c.name).slice(0, 200), 'Project Manager', 'changed', c.from.name || '(none)', ('Reassigned to ' + c.to.name + ' by ' + req.user.name).slice(0, 480), req.user.id, String(req.user.name).slice(0, 120), req.user.username ? String(req.user.username).slice(0, 40) : null]).catch(e => console.error('[reassign] event failed', e.message));
    try{ await notify({ kind: 'assigned', text: (c.name || 'A project') + ' was assigned to you by ' + req.user.name + '.', route: '/pm', toUser: c.to.id, from: req.user }); }catch(e){}
    await audit(req.user, 'project.reassign', 'project', c.id, { from: c.from, to: c.to }, req.ip);
  }
  const bidsDone = [];
  for(const m of (Array.isArray(body.bids) ? body.bids : []).slice(0, 500)){
    const t = esBy.get(String(m.toUserId)); if(!t){ bad.push('bid ' + m.id + ': not an active Estimator'); continue; }
    const [r] = await pool.query('SELECT id, name, owner_id, owner_name, project_id, status FROM est_bids WHERE id = ? AND deleted_at IS NULL', [Number(m.id) || 0]); if(!r.length) continue;
    const b = r[0]; if(Number(b.owner_id) === Number(t.id)) continue;
    await pool.query('UPDATE est_bids SET owner_id = ?, owner_name = ?, owner_username = (SELECT username FROM users WHERE id = ?), updated_at = ? WHERE id = ?', [t.id, t.name, t.id, Date.now(), b.id]);
    await pool.query('UPDATE est_tasks SET user_id = ? WHERE bid_id = ? AND done = 0', [t.id, b.id]).catch(() => {});
    await history(b.id, req.user, 'reassigned', { from: { id: b.owner_id == null ? null : Number(b.owner_id), name: b.owner_name || '' }, to: { id: t.id, name: t.name }, credit: b.project_id ? 'Money credit stays with the Estimator who handed it off' : 'Money credit moves with the bid' });
    await audit(req.user, 'bid.reassign', 'bid', b.id, { from: b.owner_name || '', to: t.name }, req.ip);
    try{ await notify({ kind: 'assigned', text: '"' + (b.name || 'A bid') + '" was assigned to you by ' + req.user.name + '.', route: '/estimator', toUser: t.id, from: req.user }); }catch(e){}
    bidsDone.push(Number(b.id));
  }
  res.json({ ok: true, projectsMoved: moved.length, bidsMoved: bidsDone.length, skipped: bad });
}));

router.get('/demo-data', R, wrap(async (req, res) => { res.json(Object.assign({ canManage: isBuilderUser(req.user) }, await demoState())); }));
router.post('/demo-data', W, wrap(async (req, res) => {
  if(!isBuilderUser(req.user)) return res.status(403).json({ error: 'forbidden' });
  const action = req.body && req.body.action, now = Date.now();
  if(action === 'archive'){
    const [u1] = await pool.query("UPDATE est_bids SET archived = 1, updated_at = ? WHERE name LIKE ? AND archived = 0", [now, DEMO_PREFIX + '%']);
    const [u2] = await pool.query("UPDATE est_catalog SET active = 0, updated_at = ?, updated_by = ? WHERE source LIKE ? AND active = 1", [now, req.user.name, 'DEMO ·%']);
    await audit(req.user, 'demo.archive', 'demo', 0, { bids: u1.affectedRows, items: u2.affectedRows }, req.ip);
    return res.json({ ok: true, archivedBids: u1.affectedRows, retiredItems: u2.affectedRows, state: await demoState() });
  }
  if(action !== 'load') return res.status(400).json({ error: 'bad_action' });
  const st = await demoState(); if(st.bids || st.items) return res.status(409).json({ error: 'already_loaded', state: st });
  const demo = require('../lib/demoData');
  const day = 86400000, at = n => new Date(now + n * day).toISOString().slice(0, 10);
  const made = { bids: [], items: [] };
  try{
  const cc = await codes.nextCodes(demo.bids.length);
  let nb = 0, ne = 0, ni = 0;
  for(let i = 0; i < demo.bids.length; i++){
    const d = demo.bids[i], row = {};
    const val = k => d[k + 'Rel'] != null ? at(d[k + 'Rel']) : (d[k] || null);
    row.name = str(DEMO_PREFIX + d.name, 200); row.store_number = str(d.storeNumber, 40); row.customer = str(d.customer, 200); row.address = str(d.address, 255); row.city = str(d.city, 100); row.state = str(d.state, 40);
    row.lat = d.lat; row.lon = d.lon; row.amount = Math.max(0, num(d.amount) || 0); row.status = STATUSES.includes(d.status) ? d.status : 'Draft';
    row.bid_due = val('bidDue'); row.bid_submitted = val('bidSubmitted'); row.decided_on = val('decidedOn'); row.start_date = val('startDate'); row.end_date = val('endDate'); row.notes = str(d.notes, 20000);
    row.owner_id = req.user.id; row.owner_name = req.user.name; row.owner_username = req.user.username || null; row.created_at = row.updated_at = now; row.project_code = cc[i];
    const cols = Object.keys(row);
    const [ins] = await pool.query('INSERT INTO est_bids (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(',') + ')', cols.map(c => row[c]));
    made.bids.push(ins.insertId); nb++; await history(ins.insertId, req.user, 'create', { name: row.name, amount: row.amount, status: row.status, demo: true });
    const est = demo.estimates[String(d.key)];
    if(est){ await pool.query('INSERT INTO est_estimates (bid_id, doc, updated_at, updated_by) VALUES (?, ?, ?, ?)', [ins.insertId, JSON.stringify(est), now, req.user.name]); ne++; }
  }
  const cats = await catList();
  for(const it of demo.catalog){
    const o = catClean(it, false, cats); o.source = str(it.source, 120);
    await pool.query('INSERT INTO est_catalog (category, name, stock_no, description, unit, unit_price, taxable, notes, source, icon, active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
      [o.category, o.name, o.stock_no, o.description, o.unit, o.unit_price, o.taxable, o.notes, o.source, o.icon || null, now, now, req.user.name]).then(r => made.items.push(r[0].insertId)); ni++;
  }
  await audit(req.user, 'demo.load', 'demo', 0, { bids: nb, estimates: ne, items: ni }, req.ip);
  res.json({ ok: true, bids: nb, estimates: ne, items: ni, state: await demoState() });
  }catch(e){
    // Undo the half-loaded rows so the button can be pressed again, and tell the Builder what the database said.
    console.error('[estimator] demo load failed', e);
    try{
      if(made.bids.length){ const q = made.bids.map(() => '?').join(','); await pool.query('DELETE FROM est_estimates WHERE bid_id IN (' + q + ')', made.bids); await pool.query('DELETE FROM est_bid_history WHERE bid_id IN (' + q + ')', made.bids); await pool.query('DELETE FROM est_bids WHERE id IN (' + q + ')', made.bids); }
      if(made.items.length) await pool.query('DELETE FROM est_catalog WHERE id IN (' + made.items.map(() => '?').join(',') + ')', made.items);
    }catch(x){ console.error('[estimator] demo cleanup failed', x.message); }
    res.status(500).json({ error: 'server_error', detail: String((e && (e.sqlMessage || e.message)) || e).slice(0, 300) });
  }
}));

// Hand-off hook: tie a bid to the PM project it became, so the bid's documents show up inside that project. Needs write on both sides.
router.post('/bids/:id/link-project', W, bidGuard, requirePerm('pm.projects', 'write'), wrap(async (req, res) => {
  const pid = req.body && req.body.projectId != null ? String(req.body.projectId).slice(0, 64) : '';
  const [b] = await pool.query('SELECT id FROM est_bids WHERE id = ?', [Number(req.params.id) || 0]);
  if(!b.length) return res.status(404).json({ error: 'not_found' });
  await pool.query('UPDATE est_bids SET project_id = ? WHERE id = ?', [pid || null, b[0].id]);
  if(pid){ try{ const [bn] = await pool.query('SELECT name, location_name FROM est_bids WHERE id = ?', [b[0].id]); if(bn[0] && String(bn[0].location_name || '').trim()) await handoff.renameProjects({ [pid]: bn[0].name }, req.user.role_key || 'owner'); }catch(e){ console.error('[name sync]', e.message); } }   // a linked project carries the bid's standard name
  await history(b[0].id, req.user, 'link_project', { projectId: pid || null });
  await audit(req.user, 'estimator.link_project', 'bid', b[0].id, { projectId: pid || null }, req.ip);
  res.json({ ok: true });
}));

// ---- Hand-off: Won bid -> PM project --------------------------------------------------------------
// Needs only estimator write: it builds the project from this bid's own estimate (the person never touches the PM board directly),
// and it is recorded in the bid history and the audit log. It refuses to run twice for one bid.
router.get('/bids/:id/handoff', R, wrap(async (req, res) => {
  const [b] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [Number(req.params.id) || 0]);
  if(!b.length) return res.status(404).json({ error: 'not_found' });
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [b[0].id]);
  let doc = null; try{ doc = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}
  const c = doc ? handoff.contractFrom(b[0], doc, '', 0) : null;
  const sow = await readSow(b[0].id);
  res.json({ status: b[0].status, projectId: b[0].project_id || null, code: b[0].project_code || '', hasEstimate: !!c, sow: { tasks: sow.tasks.length, complete: sow.complete && sow.tasks.length > 0 },
    scopes: doc ? handoff.scopeBreak(doc) : [],
    preview: c ? { lines: c.lines.length, subtotal: c.subtotal, tax: c.tax, total: c.total, estimateNumber: c.source.estimateNumber } : null });
}));
// Clone: a new Draft bid (own project number) with the old bid's details and estimate, so the original submission is never touched.
// Used when a GC comes back months later (new terms, addendums, a different scope, or after trouble with another contractor) and prices have moved.
async function cloneBid(oid, user, ip){
  const req = { user, ip };
  const [r] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [Number(oid)]);
  if(!r.length) return null;
  const o = r[0], root = o.cloned_from || o.id;
  const base = String(o.name);
  const now = Date.now(), row = {
    name: str(base, 200), location_name: o.location_name || null, store_number: o.store_number, customer: o.customer, address: o.address, city: o.city, state: o.state, lat: o.lat, lon: o.lon,
    amount: o.amount, status: 'Draft', owner_id: req.user.id, owner_name: req.user.name, owner_username: req.user.username || null,
    start_date: o.start_date, end_date: o.end_date, notes: o.notes, cloned_from: root, cloned_parent: o.id, created_at: now, updated_at: now
  };
  row.project_code = (await codes.nextCodes(1))[0];
  { const g = projectName.parse(o.name), loc = o.location_name || g.locationName;   // an older bid with no Location filled in is read from its old name
    if(loc){ row.location_name = loc; if(!row.store_number) row.store_number = g.storeNumber || null; if(!row.city) row.city = g.city || null; if(!row.state) row.state = g.state || null;
      row.name = composeName(loc, row.store_number, row.city, row.state, row.project_code); } }   // a clone gets its own code, so its name is its own
  const cols = Object.keys(row);
  const [ins] = await pool.query('INSERT INTO est_bids (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')', cols.map(c => row[c]));
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [o.id]);
  let lines = 0;
  if(e.length){
    let doc = null; try{ doc = JSON.parse(e[0].doc); }catch(x){}
    if(doc){
      doc.clonedFrom = { bidId: Number(o.id), code: o.project_code || '', number: doc.number || '', date: doc.date || '' };
      doc.number = ''; doc.date = today(); delete doc.submissions;          // new estimate number/date; the old Sent history stays with the original
      (doc.lines || []).forEach(l => { l.repriceCheck = true; });             // every line is flagged "check prices" until the estimator clears it
      lines = (doc.lines || []).length;
      await pool.query('INSERT INTO est_estimates (bid_id, doc, updated_at, updated_by) VALUES (?, ?, ?, ?)', [ins.insertId, JSON.stringify(doc), now, req.user.name]);
    }
  }
  try{   // the Scope of Work comes along too, but must be marked complete again (the estimate may change)
    const sw = await readSow(o.id);
    if(sw.tasks.length || sw.schedule.manDays != null || sw.schedule.requiredSkills.length) await pool.query('INSERT INTO est_sow (bid_id, doc, complete, updated_at, updated_by) VALUES (?, ?, 0, ?, ?)', [ins.insertId, JSON.stringify({ tasks: sw.tasks, schedule: sw.schedule }), now, req.user.name]);
  }catch(x){ console.error('clone sow failed', x); }
  // The original's files come along as the clone's own Media/Docs rows (filed under "Legacy"). They point at the SAME stored files, so nothing is duplicated on the server, and the clone can add, hide or caption its own without touching the original.
  let filesCopied = 0;
  try{
    const [mf] = await pool.query("SELECT name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden FROM media_files WHERE entity_type = 'bid' AND entity_id = ? ORDER BY id", [String(o.id)]);
    for(const f of mf){
      await pool.query("INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden, legacy_from) VALUES ('bid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [String(ins.insertId), f.name, f.stored_name, f.mime, f.size, f.sha256, f.kind, f.caption, f.uploaded_by, f.uploaded_by_name, f.uploaded_by_username, f.uploaded_at, f.hidden ? 1 : 0, o.project_code || ('#' + o.id)]);
      filesCopied++;
    }
  }catch(x){ console.error('clone media failed', x); }
  await history(ins.insertId, req.user, 'clone', { from: Number(o.id), fromCode: o.project_code || '', fromName: o.name || '', lines, files: filesCopied });
  await history(o.id, req.user, 'cloned', { to: Number(ins.insertId), toCode: row.project_code || '' });
  await audit(req.user, 'bid.clone', 'bid', ins.insertId, { from: Number(o.id), fromCode: o.project_code || '' }, req.ip);
  const [n] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [ins.insertId]);
  return shape(n[0]);
}
router.post('/bids/:id/clone', W, wrap(async (req, res) => {
  const bid = await cloneBid(req.params.id, req.user, req.ip);
  if(!bid) return res.status(404).json({ error: 'not_found' });
  res.json({ bid });
}));

// Project Managers an Estimator can hand a project to (names only). A hybrid Estimator/PM is on the list too.
const activePms = async () => (await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND u.role_key <> 'builder' AND u.id NOT IN (SELECT user_id FROM user_roles WHERE role_key = 'builder') AND (u.role_key = 'pm' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'pm')) ORDER BY u.name"))[0].map(x => ({ id: Number(x.id), name: x.name }));
router.get('/pms', R, wrap(async (req, res) => { res.json({ pms: await activePms(), me: Number(req.user.id) }); }));
router.post('/bids/:id/handoff', W, bidGuard, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const [b] = await pool.query('SELECT * FROM est_bids WHERE id = ?', [id]);
  if(!b.length) return res.status(404).json({ error: 'not_found' });
  const bid = b[0];
  if(Number(bid.archived)) return res.status(409).json({ error: 'archived' });
  if(bid.status !== 'Won') return res.status(409).json({ error: 'not_won', message: 'Mark the bid Won first.' });
  if(bid.project_id) return res.status(409).json({ error: 'already_handed_off', projectId: bid.project_id });
  { const std = composeName(bid.location_name, bid.store_number, bid.city, bid.state, bid.project_code); if(std && std !== bid.name){ await pool.query('UPDATE est_bids SET name = ?, updated_at = ? WHERE id = ?', [std, Date.now(), id]); await history(id, req.user, 'update', { name: { from: bid.name, to: std } }); bid.name = std; } }   // the project is always handed off under the standard name
  if(!String(bid.location_name || '').trim()) return res.status(409).json({ error: 'name_needed', message: 'Fill in the Location name (and Store #, City, State) on Overview & Files first. The project name is made from them so it reads the same in every branch.' });
  const pmList = await activePms(), pmPick = pmList.find(x => String(x.id) === String((req.body || {}).pmUserId));
  if(!pmList.length) return res.status(409).json({ error: 'no_pm', message: 'There is no active Project Manager yet. Add one in Admin first.' });
  if(!pmPick) return res.status(409).json({ error: 'pm_needed', message: 'Choose which Project Manager this goes to.' });
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [id]);
  let doc = null; try{ doc = e.length ? JSON.parse(e[0].doc) : null; }catch(x){}
  if(!doc || !Array.isArray(doc.lines) || !doc.lines.length) return res.status(409).json({ error: 'no_estimate', message: 'Build the estimate first; its lines become the contract.' });
  const sow = await readSow(id);
  if(!sow.complete || !sow.tasks.length) return res.status(409).json({ error: 'sow_incomplete', message: 'Finish the Scope of Work first (add the tasks, then mark it complete). It carries over to the PM.' });
  const now = Date.now();
  const names = handoff.scopeBreak(doc).map(x => x.scope);
  const want = Array.isArray(req.body && req.body.scopes) ? req.body.scopes.map(String).filter(x => names.includes(x)) : [];
  if(!(Array.isArray(req.body && req.body.scopes) && req.body.scopes.length)){ const st = await scopeRows(id), wonS = names.filter(n => (st.get(n) || {}).status === 'Won'); if(wonS.length && wonS.length < names.length) want.push(...wonS); }   // a partial award hands off only the won sections
  if(Array.isArray(req.body && req.body.scopes) && req.body.scopes.length && !want.length) return res.status(400).json({ error: 'bad_scopes', message: 'None of those scopes are on the estimate.' });
  const contract = handoff.contractFrom(bid, doc, req.user.name, now, want.length ? want : null);
  const project = handoff.withSow(handoff.projectFrom(bid, contract, now), sow, req.user.name, now);
  project.pmUserId = pmPick.id; project.pmName = pmPick.name; project.handedOffBy = req.user.name;   // the Estimator picks the PM; the PM page shows who handed it off
  { const sc = cleanSchedule(sow.schedule, await boardSkills().then(a => a.length ? a : undefined));   // the Estimator's Scope & Schedule becomes the project's schedule fields (the PM can still edit them)
    project.crewNeeded = sc.crewNeeded; if(sc.estimatedHours != null) project.estimatedHours = sc.estimatedHours; if(sc.manDays != null) project.manDays = sc.manDays;
    if(sc.requiredSkills.length) project.requiredSkills = sc.requiredSkills; if(sc.plannedStart) project.plannedStart = sc.plannedStart; if(sc.plannedEnd) project.plannedEnd = sc.plannedEnd; }
  let out;
  try{ out = await handoff.addToBoard(project, req.user.role_key === 'builder' ? 'builder' : (req.user.role_key === 'owner' ? 'owner' : 'manager')); }
  catch(x){ if(x && x.status === 503) return res.status(503).json({ error: 'busy' }); throw x; }
  // claim the bid only if nobody else did meanwhile
  const [u] = await pool.query('UPDATE est_bids SET project_id = ?, credit_user_id = COALESCE(credit_user_id, owner_id), updated_at = ? WHERE id = ? AND project_id IS NULL', [out.projectId, now, id]);   // the money credit locks to the Estimator who owns it now
  await history(id, req.user, 'handoff', { projectId: out.projectId, code: out.code, pm: pmPick.name, lines: contract.lines.length, tasks: sow.tasks.length, total: contract.total, scopes: contract.scopes ? contract.scopes.map(x => x.scope) : undefined });
  await audit(req.user, 'estimator.handoff', 'bid', id, { projectId: out.projectId, code: out.code, pm: pmPick.name, total: contract.total }, req.ip);
  try{ if(Number(pmPick.id) !== Number(req.user.id)) await notify({ kind: 'handoff', text: (bid.name || 'A project') + ' was handed off to you by ' + req.user.name + ' (' + out.code + ').', route: '/pm', toUser: pmPick.id, from: req.user }); }catch(x){ console.error('handoff notify failed', x); }
  res.json({ ok: true, projectId: out.projectId, code: out.code, lines: contract.lines.length, total: contract.total, claimed: u.affectedRows === 1 });
}));

// ---- Dashboard: next steps worked out from each bid, the person's own to-dos, and the monthly analytics ----
const canSeeAll = req => editlock.isOwnerish(req.user);   // the Owner and Builder only (not Admin): everyone else's numbers are their own
router.get('/tasks', R, wrap(async (req, res) => {
  const all = req.query.all === '1' && canSeeAll(req);
  const [bids] = await pool.query("SELECT * FROM est_bids WHERE archived = 0 AND status IN ('Draft', 'Bidding', 'Won')" + (all ? '' : ' AND owner_id = ?'), all ? [] : [req.user.id]);
  const ids = bids.map(b => Number(b.id)), docs = {}, hasFiles = new Set();
  if(ids.length){
    const ph = ids.map(() => '?').join(',');
    const [d] = await pool.query('SELECT bid_id, doc FROM est_estimates WHERE bid_id IN (' + ph + ')', ids);
    d.forEach(x => { try{ docs[x.bid_id] = JSON.parse(x.doc); }catch(e){} });
    const [all2] = await pool.query('SELECT id, cloned_parent FROM est_bids WHERE cloned_parent IS NOT NULL OR id IN (' + ph + ')', ids);
    const parent = {}; all2.forEach(x => { parent[Number(x.id)] = x.cloned_parent ? Number(x.cloned_parent) : 0; });
    const [fc] = await pool.query("SELECT DISTINCT entity_id FROM media_files WHERE entity_type = 'bid' AND hidden = 0");
    const withFiles = new Set(fc.map(x => Number(x.entity_id)));
    for(const id of ids){ let cur = id, n = 0; while(cur && n++ < 25){ if(withFiles.has(cur)){ hasFiles.add(id); break; } cur = parent[cur] || 0; } }
  }
  const noContract = new Set();
  const pids = bids.filter(b => b.status === 'Won' && b.project_id).map(b => String(b.project_id));
  if(pids.length){ const [have] = await pool.query('SELECT project_id FROM est_contracts WHERE project_id IN (' + pids.map(() => '?').join(',') + ')', pids); const got = new Set(have.map(x => String(x.project_id))); pids.forEach(x => { if(!got.has(x)) noContract.add(x); }); }
  const auto = tasksLib.autoTasks({ bids, docs, hasFiles, today: today(), noContract });
  const [mine] = await pool.query('SELECT t.*, b.name AS bid_name, b.project_code AS bid_code FROM est_tasks t LEFT JOIN est_bids b ON b.id = t.bid_id WHERE t.user_id = ? AND (t.done = 0 OR t.done_at > ?) ORDER BY t.done, t.due IS NULL, t.due, t.id', [req.user.id, Date.now() - 24 * 3600 * 1000]);
  res.json({ auto, mine: mine.map(t => ({ id: Number(t.id), text: t.text, due: t.due || '', done: !!Number(t.done), bidId: t.bid_id == null ? null : Number(t.bid_id), bidName: t.bid_name || '', code: t.bid_code || '' })), all, canAll: canSeeAll(req) });
}));
router.post('/tasks', W, wrap(async (req, res) => {
  const b = req.body || {}, text = str(String(b.text || '').trim(), 300); if(!text) return res.status(400).json({ error: 'text_required' });
  if(!dateOk(b.due)) return res.status(400).json({ error: 'bad_date' });
  let bidId = null; if(b.bidId){ const [x] = await pool.query('SELECT id FROM est_bids WHERE id = ?', [Number(b.bidId)]); if(!x.length) return res.status(400).json({ error: 'bad_bid' }); bidId = x[0].id; }
  const [r] = await pool.query('INSERT INTO est_tasks (user_id, bid_id, text, due, created_at) VALUES (?, ?, ?, ?, ?)', [req.user.id, bidId, text, b.due || null, Date.now()]);
  res.json({ id: Number(r.insertId) });
}));
router.patch('/tasks/:id', W, wrap(async (req, res) => {
  const b = req.body || {}, sets = [], vals = [];
  if(b.done !== undefined){ sets.push('done = ?', 'done_at = ?'); vals.push(b.done ? 1 : 0, b.done ? Date.now() : null); }
  if(b.text !== undefined){ const t = str(String(b.text).trim(), 300); if(!t) return res.status(400).json({ error: 'text_required' }); sets.push('text = ?'); vals.push(t); }
  if(b.due !== undefined){ if(!dateOk(b.due)) return res.status(400).json({ error: 'bad_date' }); sets.push('due = ?'); vals.push(b.due || null); }
  if(!sets.length) return res.json({ ok: true });
  const [r] = await pool.query('UPDATE est_tasks SET ' + sets.join(', ') + ' WHERE id = ? AND user_id = ?', [...vals, Number(req.params.id) || 0, req.user.id]);
  if(!r.affectedRows) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
}));
router.delete('/tasks/:id', W, wrap(async (req, res) => {
  await pool.query('DELETE FROM est_tasks WHERE id = ? AND user_id = ?', [Number(req.params.id) || 0, req.user.id]);
  res.json({ ok: true });
}));
// Tax Watch: contracted (Won) work per state and calendar year, by start date, against the tax threshold (see lib/taxwatch.js). Company-wide for every Estimator, Owner and Builder.
// The value of a bid is its estimate subtotal BEFORE tax (alternate lines left out); a bid with no estimate yet uses its typed bid amount (source "bid").
router.get('/tax-watch', R, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT b.id, b.name, b.state, b.status, b.start_date, b.amount, b.archived, e.doc FROM est_bids b LEFT JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL AND b.status <> \'Legacy\'');
  const bids = rows.map(r => {
    let value = null;
    if(r.doc){ try{ const d = JSON.parse(r.doc); if(d && Array.isArray(d.lines)) value = d.lines.filter(l => !l.alt && !l.forScope).reduce((a, l) => a + (Number(l.amount) || 0), 0); }catch(e){} }
    const est = value != null && value > 0;
    return { id: Number(r.id), name: r.name, state: r.state, status: r.status, start_date: r.start_date || null, archived: !!Number(r.archived), value: est ? value : Number(r.amount) || 0, source: est ? 'estimate' : 'bid' };
  });
  res.json(taxwatch.compute(bids, today().slice(0, 4)));
}));
// Analytics: bid totals, conversion and awards by month. Counts archived bids too (history); "mine" unless the person may see everyone.
router.get('/analytics', R, wrap(async (req, res) => {
  const see = canSeeAll(req), n = [6, 12, 24].includes(Number(req.query.months)) ? Number(req.query.months) : 12;
  const pick = see && req.query.userId ? Number(req.query.userId) : null, all = see && !pick && req.query.all === '1';
  const uid = pick || req.user.id;
  const [rows] = await pool.query('SELECT status, amount, bid_submitted, decided_on, owner_id, created_at, updated_at FROM est_bids WHERE deleted_at IS NULL' + (all ? '' : ' AND owner_id = ?'), all ? [] : [uid]);
  let who = { id: Number(req.user.id), name: req.user.name }, people = [];
  if(see){
    const [us] = await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND (u.id IN (SELECT owner_id FROM est_bids WHERE owner_id IS NOT NULL) OR u.role_key = 'estimator' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'estimator')) ORDER BY u.name");
    people = us.map(u => ({ id: Number(u.id), name: u.name }));
    if(pick){ const f = people.find(x => x.id === pick); if(f) who = f; else { const [u1] = await pool.query('SELECT id, name FROM users WHERE id = ?', [pick]); if(u1.length) who = { id: Number(u1[0].id), name: u1[0].name }; } }
  }
  res.json(Object.assign({ all, canAll: see, who, people, monthsBack: n }, tasksLib.monthly(rows, today().slice(0, 7), n)));
}));
// Company-wide Price Book use: which catalog items are bid and won most. Open to every Estimator and PM (it says nothing about who bid what).
router.get('/pricebook-usage', R, wrap(async (req, res) => {
  const [docs] = await pool.query('SELECT b.id, b.status, e.doc FROM est_bids b JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL AND b.merged_into IS NULL');
  const by = new Map();
  for(const b of docs){
    let doc = null; try{ doc = JSON.parse(b.doc); }catch(e){} if(!doc || !Array.isArray(doc.lines)) continue;
    for(const l of doc.lines) for(const r of (l.rows || [])){
      const id = r && Number(r.catalogId); if(!id) continue;
      const o = by.get(id) || { id, bids: new Set(), won: new Set(), amt: 0, wonAmt: 0 }; by.set(id, o);
      const amt = (Number(r.price) || 0) * (Number(r.qty) || 1); o.bids.add(b.id); o.amt += amt; if(b.status === 'Won'){ o.won.add(b.id); o.wonAmt += amt; }
    }
  }
  const ids = [...by.keys()]; const names = new Map();
  if(ids.length){ const [it] = await pool.query('SELECT id, name FROM est_catalog WHERE id IN (' + ids.map(() => '?').join(',') + ')', ids); it.forEach(x => names.set(Number(x.id), x.name)); }
  const items = [...by.values()].map(o => ({ id: o.id, name: names.get(o.id) || ('Item ' + o.id), bids: o.bids.size, won: o.won.size, amount: Math.round(o.amt * 100) / 100, wonAmount: Math.round(o.wonAmt * 100) / 100 }))
    .sort((a, b) => b.bids - a.bids || b.wonAmount - a.wonAmount).slice(0, 25);
  res.json({ items });
}));
// Leaderboards: Owner / Builder only. One row per Estimator (this month or the year so far) and per Project Manager.
router.get('/leaderboard', R, ownerOnly, wrap(async (req, res) => {
  const per = lbLib.periodFor(['ytd', 'last', 'lastyear', 'all'].includes(req.query.period) ? req.query.period : 'month', today());
  const [rows] = await pool.query('SELECT status, amount, bid_submitted, decided_on, owner_id, owner_name FROM est_bids WHERE deleted_at IS NULL');
  const [us] = await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND (u.role_key = 'estimator' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'estimator'))");
  const out = lbLib.estimatorBoard(rows, us.map(u => ({ id: Number(u.id), name: u.name })), per); out.trend = lbLib.trendFor(rows, today());
  res.json(out);
}));
router.get('/future', R, ownerOnly, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT status, amount, start_date, owner_id FROM est_bids WHERE deleted_at IS NULL AND archived = 0');
  const [us] = await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND (u.role_key = 'estimator' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'estimator'))");
  const out = lbLib.futureBoard(rows, us.map(u => ({ id: Number(u.id), name: u.name })), today());
  const { board } = await handoff.readBoard(); const pmc = lbLib.pmBoard(board, []).company; out.pm = { toBill: Math.max(0, pmc.contract - pmc.billed), contract: pmc.contract, billed: pmc.billed };
  res.json(out);
}));
router.get('/timeline', R, ownerOnly, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT status, amount, start_date, bid_submitted, decided_on, bid_due FROM est_bids WHERE deleted_at IS NULL AND archived = 0');
  const { board } = await handoff.readBoard();
  const out = lbLib.timelineBoard(rows, board, today());
  try{   // v10.33: retainage held (past) and still expected to be collected (ahead)
    const rl = require('../lib/retainage'), [ci] = [await pool.query('SELECT project_id, data FROM ar_items')], items = {}; ci[0].forEach(x => { try{ items[x.project_id] = JSON.parse(x.data); }catch(e){} });
    const [cc] = await pool.query('SELECT project_id, retention_pct FROM est_contracts WHERE retention_pct IS NOT NULL').catch(() => [[]]), contracts = {}; cc.forEach(x => { contracts[String(x.project_id)] = Number(x.retention_pct); });
    const series = rl.heldSeries(board, contracts, items, out.months, out.today), ci2 = out.curIndex;
    out.retainage = { past: series.map((v, i) => i <= ci2 ? v : null), ahead: series.map((v, i) => i >= ci2 ? v : null) };
    out.tiles.retainageHeld = rl.overview(rl.projectRows(board, contracts, items, out.today), out.today).tiles.held;
  }catch(e){ console.error('[timeline retainage]', e.message); }
  res.json(out);
}));
router.get('/pm-leaderboard', R, ownerOnly, wrap(async (req, res) => {
  const { board } = await handoff.readBoard();
  const [us] = await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND u.role_key <> 'builder' AND u.id NOT IN (SELECT user_id FROM user_roles WHERE role_key = 'builder') AND (u.role_key = 'pm' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'pm'))");
  res.json(lbLib.pmBoard(board, us.map(u => ({ id: Number(u.id), name: u.name }))));
}));

// ---- Product catalog (Price Book & Rates pane) ----------------------------------------------------
const { lvl } = require('../lib/catalog');
// Reading the catalog: Price Book access (Owner/Estimator) or the PM's view-only catalog pane. Editing stays with the Price Book.
const PB_R = (req, res, next) => (req.perms && (lvl(req.perms['estimator.pricebook']) >= 1 || lvl(req.perms['pm.catalog']) >= 1)) ? next() : res.status(403).json({ error: 'forbidden', need: 'pm.catalog:read' });
const PB_W = requirePerm('estimator.pricebook', 'write');
const canCost = req => !!(req.perms && lvl(req.perms['estimator.pricebook']) >= 1);   // PMs can see the sales price (for change orders) but never the cost behind it
const UNITS = ['ea', 'ft', 'lb', 'hr', 'day', 'ls', 'sf', 'ton', 'mi'];
const ICONS = ['steel', 'bolt', 'tool', 'wrench', 'truck', 'bed', 'fuel', 'paint', 'forklift', 'crane', 'doc', 'box'];   // built-in pictograms (the screen draws them) for items with no photo
const CATS = ['General', 'Materials', 'Consumables', 'Fabrication', 'Installation', 'Transport', 'Coatings', 'Other'];
const catOne = async id => { const [x] = await pool.query('SELECT c.*, i.updated_at AS image_at FROM est_catalog c LEFT JOIN est_catalog_images i ON i.item_id = c.id WHERE c.id = ?', [id]); return x[0]; };
const catShape = (r, canCost) => ({ costMode: !!Number(r.cost_mode), ...(canCost ? { materialCost: r.material_cost == null ? null : Number(r.material_cost), laborCost: r.labor_cost == null ? null : Number(r.labor_cost), markupPct: r.markup_pct == null ? null : Number(r.markup_pct) } : {}), sections: String(r.sections || '').split('|').filter(Boolean), id: Number(r.id), category: r.category, name: r.name, stockNo: r.stock_no || '', description: r.description || '', unit: r.unit, unitPrice: r.unit_price == null ? null : Number(r.unit_price),
  taxable: !!Number(r.taxable), notes: r.notes || '', source: r.source || '', icon: r.icon || '', imageAt: r.image_at ? Number(r.image_at) : null, active: !!Number(r.active), updatedAt: Number(r.updated_at), updatedBy: r.updated_by || '' });
// Categories (the filter bubbles on the Catalog pane) live in est_catalog_cats; the first read seeds the standard set plus any category an item already uses.
async function catList(){
  let [rows] = await pool.query('SELECT name FROM est_catalog_cats ORDER BY sort_no, name');
  if(!rows.length){
    const [used] = await pool.query('SELECT DISTINCT category FROM est_catalog');
    const names = CATS.concat(used.map(u => u.category).filter(c => c && !CATS.includes(c))); const now = Date.now();
    for(let i = 0; i < names.length; i++) await pool.query('INSERT IGNORE INTO est_catalog_cats (name, sort_no, created_at, created_by) VALUES (?, ?, ?, ?)', [names[i], i, now, 'System']);
    rows = names.map(name => ({ name }));
  }
  return rows.map(r => r.name);
}
// An item priced from cost: sales price = (material + labor) x (1 + markup %). Computed here so every screen shows the same number.
function costFix(o, cur){
  const g = (k, d) => (k in o ? o[k] : (cur ? cur[k] : d));
  if(!Number(g('cost_mode', 0))) return o;
  const m = Number(g('material_cost', 0)) || 0, l = Number(g('labor_cost', 0)) || 0, mk = Number(g('markup_pct', 0)) || 0;
  o.unit_price = (g('material_cost', null) == null && g('labor_cost', null) == null) ? null : Math.round((m + l) * (1 + mk / 100) * 100) / 100;
  return o;
}
function catClean(b, partial, cats){
  const o = {};
  const set = (k, col, v) => { if(!partial || b[k] !== undefined) o[col] = v; };
  set('category', 'category', cats.includes(b.category) ? b.category : (cats.includes('Materials') ? 'Materials' : cats[0]));
  set('name', 'name', require('../lib/catalogHistory').titleCase(str(b.name, 200) || ''));
  set('stockNo', 'stock_no', str(b.stockNo, 80) || null);
  set('description', 'description', str(b.description, 4000) || null);
  set('unit', 'unit', UNITS.includes(b.unit) ? b.unit : 'ea');
  set('unitPrice', 'unit_price', b.unitPrice === '' || b.unitPrice == null ? null : Math.max(0, num(b.unitPrice) || 0));
  set('taxable', 'taxable', b.taxable === false || b.taxable === 0 ? 0 : 1);
  set('notes', 'notes', str(b.notes, 2000) || null);
  set('source', 'source', str(b.source, 120) || null);
  set('sections', 'sections', Array.isArray(b.sections) ? (b.sections.filter(k => require('../lib/structure').KEYS.includes(k)).join('|') || null) : null);
  set('icon', 'icon', ICONS.includes(b.icon) ? b.icon : null);
  set('costMode', 'cost_mode', b.costMode ? 1 : 0);
  const money0 = v => v === '' || v == null ? null : Math.max(0, Math.round((num(v) || 0) * 100) / 100);
  set('materialCost', 'material_cost', money0(b.materialCost));
  set('laborCost', 'labor_cost', money0(b.laborCost));
  set('markupPct', 'markup_pct', b.markupPct === '' || b.markupPct == null ? null : Math.min(1000, Math.max(0, num(b.markupPct) || 0)));
  return o;
}
router.get('/catalog', PB_R, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT c.*, i.updated_at AS image_at FROM est_catalog c LEFT JOIN est_catalog_images i ON i.item_id = c.id ORDER BY c.active DESC, c.category, c.name');
  const hist = await require('../lib/catalogHistory').statsMap(pool).catch(() => new Map());
  res.json({ items: rows.map(r => Object.assign(catShape(r, canCost(req)), { history: hist.get(Number(r.id)) || null })), categories: await catList(), units: UNITS, structure: require('../lib/structure').STRUCT });
}));
// Export the catalog to Excel (falls back to CSV if the library is missing). Cost columns only for people allowed to see cost.
router.get('/catalog/export', PB_R, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM est_catalog ORDER BY active DESC, category, name');
  const hist = await require('../lib/catalogHistory').statsMap(pool).catch(() => new Map());
  const cost = canCost(req);
  const cols = ['ID', 'Category', 'Name', 'Stock #', 'Description', 'Unit', 'Unit price', 'Taxable', 'Status', 'Source', 'Notes', 'History bids', 'History min', 'History median', 'History max', 'History last']
    .concat(cost ? ['Material cost', 'Labor cost'] : []);
  const data = rows.map(r => { const h = hist.get(Number(r.id)) || {}; const s = catShape(r, cost);
    return [Number(r.id), s.category, s.name, s.stockNo || '', s.description || '', s.unit || '', s.unitPrice == null ? '' : s.unitPrice, s.taxable ? 'Yes' : 'No', s.active ? 'Active' : 'Trash', s.source || '', s.notes || '',
      h.n || '', h.min == null ? '' : h.min, h.median == null ? '' : h.median, h.max == null ? '' : h.max, h.last == null ? '' : h.last]
      .concat(cost ? [s.materialCost == null ? '' : s.materialCost, s.laborCost == null ? '' : s.laborCost] : []); });
  let ExcelJS = null; try{ ExcelJS = require('exceljs'); }catch(e){}
  if(ExcelJS){
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Catalog');
    ws.addRow(cols).font = { bold: true }; data.forEach(d => ws.addRow(d)); ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.columns.forEach((c, i) => { c.width = [6, 14, 40, 12, 40, 7, 11, 8, 8, 12, 30][i] || 12; });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', 'attachment; filename="catalog.xlsx"');
    return res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  }
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="catalog.csv"');
  res.send('\ufeff' + [cols].concat(data).map(r => r.map(q).join(',')).join('\r\n'));
}));
// Empty Trash (Builder only): permanently deletes trashed catalog items that no bid or estimate uses. Preview first, then confirm.
async function trashPlan(){
  const [items] = await pool.query('SELECT id, name, category FROM est_catalog WHERE active = 0');
  if(!items.length) return { items: [], kept: [] };
  const [docs] = await pool.query('SELECT doc FROM est_estimates'); const used = new Set();
  for(const d of docs){ const t = String(d.doc || ''); const re = /"catalogId"\s*:\s*"?(\d+)/g; let m; while((m = re.exec(t))) used.add(Number(m[1])); }
  return { items: items.filter(i => !used.has(Number(i.id))), kept: items.filter(i => used.has(Number(i.id))) };
}
router.get('/catalog/trash', PB_R, builderOnly, wrap(async (req, res) => { const p = await trashPlan(); res.json({ deletable: p.items.length, keptInUse: p.kept.length }); }));
router.post('/catalog/trash/empty', PB_W, builderOnly, wrap(async (req, res) => {
  const p = await trashPlan(); if(!req.body || req.body.confirm !== 'DELETE') return res.status(400).json({ error: 'confirm required' });
  const ids = p.items.map(i => Number(i.id)); let n = 0;
  for(let i = 0; i < ids.length; i += 200){ const part = ids.slice(i, i + 200);
    await pool.query('DELETE FROM est_catalog_images WHERE item_id IN (?)', [part]).catch(() => {});
    await pool.query('DELETE FROM est_catalog_stats WHERE item_id IN (?)', [part]).catch(() => {});
    const [r] = await pool.query('DELETE FROM est_catalog WHERE active = 0 AND id IN (?)', [part]); n += r.affectedRows || 0; }
  await audit(req.user, 'catalog.empty_trash', 'catalog', 0, { deleted: n, keptInUse: p.kept.length, names: p.items.slice(0, 50).map(i => i.name) }, req.ip);
  res.json({ ok: true, deleted: n, keptInUse: p.kept.length });
}));
router.post('/catalog', PB_W, wrap(async (req, res) => {
  const o = costFix(catClean(req.body || {}, false, await catList()), null);
  if(!o.name) return res.status(400).json({ error: 'name_required' });
  const now = Date.now();
  const [r] = await pool.query('INSERT INTO est_catalog (category, name, stock_no, description, unit, unit_price, taxable, notes, source, icon, cost_mode, material_cost, labor_cost, markup_pct, active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
    [o.category, o.name, o.stock_no, o.description, o.unit, o.unit_price, o.taxable, o.notes, o.source, o.icon || null, o.cost_mode || 0, o.material_cost == null ? null : o.material_cost, o.labor_cost == null ? null : o.labor_cost, o.markup_pct == null ? null : o.markup_pct, now, now, req.user.name]);
  await audit(req.user, 'catalog.add', 'catalog', r.insertId, { name: o.name, unitPrice: o.unit_price }, req.ip);
  res.json(catShape(await catOne(r.insertId), true));
}));
router.patch('/catalog/:id', PB_W, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const [cur] = await pool.query('SELECT * FROM est_catalog WHERE id = ?', [id]);
  if(!cur.length) return res.status(404).json({ error: 'not_found' });
  const cats = await catList();
  if(req.body && req.body.category !== undefined && !cats.includes(req.body.category)) return res.status(400).json({ error: 'bad_category' });
  const o = costFix(catClean(req.body || {}, true, cats), cur[0]);
  if('name' in o && !o.name) return res.status(400).json({ error: 'name_required' });
  const keys = Object.keys(o); const ch = {};
  keys.forEach(k => { if(String(cur[0][k] == null ? '' : cur[0][k]) !== String(o[k] == null ? '' : o[k])) ch[k] = { from: cur[0][k], to: o[k] }; });
  if(!Object.keys(ch).length) return res.json(catShape(await catOne(id), true));
  await pool.query('UPDATE est_catalog SET ' + keys.map(k => k + ' = ?').join(', ') + ', updated_at = ?, updated_by = ? WHERE id = ?', keys.map(k => o[k]).concat([Date.now(), req.user.name, id]));
  await audit(req.user, 'catalog.edit', 'catalog', id, ch, req.ip);
  res.json(catShape(await catOne(id), true));
}));
// Item picture: the screen shrinks the photo (max 1600 px, JPEG) before sending; the server still checks type, size and the file's own signature.
const IMG_OK = { 'image/jpeg': b => b[0] === 0xFF && b[1] === 0xD8, 'image/png': b => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])), 'image/webp': b => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' };
router.put('/catalog/:id/image', PB_W, express.raw({ type: () => true, limit: '4mb' }), wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, body = req.body, mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const [it] = await pool.query('SELECT id, name FROM est_catalog WHERE id = ?', [id]); if(!it.length) return res.status(404).json({ error: 'not_found' });
  if(!Buffer.isBuffer(body) || !body.length) return res.status(400).json({ error: 'empty_file' });
  if(!IMG_OK[mime]) return res.status(415).json({ error: 'use_jpg_png_or_webp' });
  if(!IMG_OK[mime](body)) return res.status(415).json({ error: 'file_does_not_match_its_type' });
  const now = Date.now();
  await pool.query('INSERT INTO est_catalog_images (item_id, mime, size, data, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE mime = VALUES(mime), size = VALUES(size), data = VALUES(data), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)', [id, mime, body.length, body, now, req.user.name]);
  await audit(req.user, 'catalog.image_set', 'catalog', id, { name: it[0].name, bytes: body.length }, req.ip);
  res.json(catShape(await catOne(id), true));
}));
router.post('/catalog/:id/image/remove', PB_W, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const [r] = await pool.query('DELETE FROM est_catalog_images WHERE item_id = ?', [id]);
  if(r.affectedRows) await audit(req.user, 'catalog.image_remove', 'catalog', id, null, req.ip);
  res.json({ ok: true });
}));
router.get('/catalog/:id/analytics', PB_R, wrap(async (req, res) => {
  const r = await require('../lib/catalogHistory').itemUses(pool, Number(req.params.id) || 0); if(!r) return res.status(404).json({ error: 'not_found' }); res.json(r);
}));
router.get('/catalog/:id/image', PB_R, wrap(async (req, res) => {
  const [r] = await pool.query('SELECT mime, data, updated_at FROM est_catalog_images WHERE item_id = ?', [Number(req.params.id) || 0]);
  if(!r.length) return res.status(404).json({ error: 'no_image' });
  res.set({ 'Content-Type': r[0].mime, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  res.send(r[0].data);   // the screen asks for ?v=<imageAt>, so a replaced picture is a new address and the old one can be cached for good
}));
// Add / rename / delete a category (filter bubble). Delete only when no item (retired ones included) is filed under it, so nothing is ever orphaned.
const catName = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 40);
router.post('/catalog-categories', PB_W, wrap(async (req, res) => {
  const name = catName(req.body && req.body.name); if(!name) return res.status(400).json({ error: 'name_required' });
  const cats = await catList(); if(cats.some(c => c.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'already_exists' });
  await pool.query('INSERT INTO est_catalog_cats (name, sort_no, created_at, created_by) VALUES (?, ?, ?, ?)', [name, cats.length, Date.now(), req.user.name]);
  await audit(req.user, 'catalog.category_add', 'catalog', null, { name }, req.ip);
  res.json({ categories: await catList() });
}));
router.patch('/catalog-categories', PB_W, wrap(async (req, res) => {
  const from = catName(req.body && req.body.from), to = catName(req.body && req.body.to); if(!from || !to) return res.status(400).json({ error: 'name_required' });
  const cats = await catList(); if(!cats.includes(from)) return res.status(404).json({ error: 'not_found' });
  if(from !== to && cats.some(c => c.toLowerCase() === to.toLowerCase() && c !== from)) return res.status(409).json({ error: 'already_exists' });
  if(from !== to){
    await pool.query('UPDATE est_catalog_cats SET name = ? WHERE name = ?', [to, from]);
    await pool.query('UPDATE est_catalog SET category = ? WHERE category = ?', [to, from]);
    await audit(req.user, 'catalog.category_rename', 'catalog', null, { from, to }, req.ip);
  }
  res.json({ categories: await catList() });
}));
router.post('/catalog-categories/delete', PB_W, wrap(async (req, res) => {
  const name = catName(req.body && req.body.name); const cats = await catList(); if(!cats.includes(name)) return res.status(404).json({ error: 'not_found' });
  const [n] = await pool.query('SELECT COUNT(*) AS n FROM est_catalog WHERE category = ?', [name]);
  if(Number(n[0].n) > 0) return res.status(409).json({ error: 'category_in_use', count: Number(n[0].n) });
  await pool.query('DELETE FROM est_catalog_cats WHERE name = ?', [name]);
  await audit(req.user, 'catalog.category_delete', 'catalog', null, { name }, req.ip);
  res.json({ categories: await catList() });
}));
// "Remove" = retire. The item stays on every estimate that used it and can be restored.
[['retire', 0], ['restore', 1]].forEach(([verb, val]) => {
  router.post('/catalog/:id/' + verb, PB_W, wrap(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const [r] = await pool.query('UPDATE est_catalog SET active = ?, updated_at = ?, updated_by = ? WHERE id = ?', [val, Date.now(), req.user.name, id]);
    if(!r.affectedRows) return res.status(404).json({ error: 'not_found' });
    await audit(req.user, 'catalog.' + verb, 'catalog', id, null, req.ip);
    res.json({ ok: true });
  }));
});


// ---------- CRM: general contractors (GCs) ----------
// Anyone who can open estimates can read the list (it fills the customer box); changing it needs the Customers & Contacts pane.
const GC_W = requirePerm('estimator.customers', 'write');
const gcClean = b => ({ name: (str(b.name, 200) || '').trim(), aka: str(b.aka, 1000), contact: str(b.contact, 160), phone: str(b.phone, 60), email: str(b.email, 160), address: str(b.address, 255), city: str(b.city, 100), state: str(b.state, 40), zip: str(b.zip, 20), notes: str(b.notes, 4000), kind: b.kind === 'customer' ? 'customer' : 'gc' });
const BID_ROW = r => ({ id: Number(r.id), name: r.name, status: r.status, amount: Number(r.amount) || 0, city: r.city || '', state: r.state || '', bidDue: r.bid_due || '', startDate: r.start_date || '', decidedOn: r.decided_on || '', customer: r.customer || '', owner: r.owner_name || '' });
async function gcBids(){
  const [rows] = await pool.query('SELECT id, name, customer, status, amount, city, state, bid_due, start_date, decided_on, owner_name FROM est_bids WHERE deleted_at IS NULL AND archived = 0');
  return rows.map(BID_ROW);
}
async function gcHistory(gcId, user, action, changes){
  await pool.query('INSERT INTO est_gc_history (gc_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [gcId, Date.now(), user.id, user.name, user.username || null, action, changes ? JSON.stringify(changes) : null]);
}
router.get('/gcs/:id/history', R, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT at, user_name, user_username, action, changes FROM est_gc_history WHERE gc_id = ? ORDER BY at DESC, id DESC LIMIT 500', [Number(req.params.id) || 0]);
  res.json({ history: rows.map(r => { let c = null; try{ c = r.changes ? JSON.parse(r.changes) : null; }catch(e){} return { at: Number(r.at), name: r.user_name, username: r.user_username, action: r.action, changes: c }; }) });
}));
router.get('/gcs', R, wrap(async (req, res) => {
  const gcs = await gcLib.list(false), bids = await gcBids(), owned = new Set(), out = [];
  const act = gcs.filter(g => g.active);
  const byGc = new Map(gcs.map(g => [g.id, []])), loose = new Map();
  for(const b of bids){
    const g = gcLib.match(act, b.customer);
    if(g){ byGc.get(g.id).push(b); owned.add(b.id); }
    else if(String(b.customer || '').trim() && !gcLib.junkName(b.customer)){ const k = gcLib.norm(b.customer) || b.customer; const e = loose.get(k) || { name: b.customer.trim(), count: 0, bidIds: [] }; e.count++; e.bidIds.push(b.id); loose.set(k, e); }
  }
  // pre-fill each unlisted name from its newest bid that has customer lines / contacts on the estimate
  for(const e of loose.values()){
    const ids = e.bidIds.sort((a, b) => b - a).slice(0, 6); delete e.bidIds; e.pre = {};
    try{ const [ds] = await pool.query('SELECT bid_id, doc FROM est_estimates WHERE bid_id IN (' + ids.map(() => '?').join(',') + ')', ids); ds.sort((a, b) => b.bid_id - a.bid_id);
      for(const r of ds){ let doc = null; try{ doc = JSON.parse(r.doc); }catch(x){} const f = doc && gcLib.fromEstimate(doc); if(f && Object.values(f).some(Boolean)){ e.pre = f; break; } } }catch(x){}
  }
  for(const g of gcs){
    const bs = byGc.get(g.id).sort((a, b) => String(b.bidDue || b.startDate || '').localeCompare(String(a.bidDue || a.startDate || '')) || b.id - a.id), won = bs.filter(b => b.status === 'Won'), cnt = bs.filter(b => b.status !== 'Legacy');   // Joist bids are listed but counted nowhere
    out.push(Object.assign({}, g, { printLines: gcLib.printLines(g), stats: { bids: cnt.length, won: won.length, bidTotal: Math.round(cnt.reduce((a, b) => a + b.amount, 0) * 100) / 100, wonTotal: Math.round(won.reduce((a, b) => a + b.amount, 0) * 100) / 100, lastBid: (cnt[0] && (cnt[0].bidDue || cnt[0].startDate)) || '' }, bids: bs }));
  }
  res.json({ gcs: out, unlisted: Array.from(loose.values()).sort((a, b) => b.count - a.count).slice(0, 60), canEdit: !!(req.perms && lvl(req.perms['estimator.customers']) >= 2) });
}));
// CRM clean-up from the bids (Builder only): preview, apply the ticked items, undo a run.
router.post('/gcs', GC_W, wrap(async (req, res) => {
  const o = gcClean(req.body || {});
  if(!o.name) return res.status(400).json({ error: 'name_required' });
  const dup = gcLib.match((await gcLib.list(true)), o.name);
  if(dup && gcLib.norm(dup.name) === gcLib.norm(o.name)) return res.status(409).json({ error: 'duplicate', message: dup.name + ' is already in the CRM.', id: dup.id });
  const now = Date.now();
  const [r] = await pool.query('INSERT INTO est_gcs (name, aka, contact, phone, email, address, city, state, zip, notes, kind, active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [o.name, o.aka, o.contact, o.phone, o.email, o.address, o.city, o.state, o.zip, o.notes, o.kind, now, now, req.user.name]);
  await gcHistory(r.insertId, req.user, 'create', { name: o.name });
  await audit(req.user, 'crm.add', 'gc', r.insertId, { name: o.name }, req.ip);
  res.json({ ok: true, id: Number(r.insertId) });
}));
// Select several contacts and turn them off (or back on). Nothing is erased; the CRM keeps the history and "Show turned off" lists them.
router.post('/gcs/bulk-active', GC_W, DEL, wrap(async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0).slice(0, 2000), on = req.body && req.body.active ? 1 : 0; let changed = 0;
  for(const id of ids){
    const [cur] = await pool.query('SELECT active FROM est_gcs WHERE id = ?', [id]); if(!cur.length || Number(cur[0].active) === on) continue;
    await pool.query('UPDATE est_gcs SET active = ?, updated_at = ?, updated_by = ? WHERE id = ?', [on, Date.now(), req.user.name, id]);
    await gcHistory(id, req.user, on ? 'on' : 'off', { active: { from: !on, to: !!on } }); changed++;
  }
  await audit(req.user, 'crm.bulk_' + (on ? 'on' : 'off'), 'gc', 0, { ids, changed }, req.ip);
  res.json({ ok: true, changed });
}));
router.patch('/gcs/:id', GC_W, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, [cur] = await pool.query('SELECT * FROM est_gcs WHERE id = ?', [id]);
  if(!cur.length) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {}, o = gcClean(Object.assign({}, cur[0], b)), ch = {};
  if(!o.name) return res.status(400).json({ error: 'name_required' });
  for(const k of ['name', 'aka', 'contact', 'phone', 'email', 'address', 'city', 'state', 'zip', 'notes', 'kind']) if(b[k] !== undefined && String(o[k] == null ? '' : o[k]) !== String(cur[0][k] == null ? '' : cur[0][k])) ch[k] = { from: cur[0][k] || null, to: o[k] };
  const set = Object.keys(ch).map(k => k + ' = ?'), vals = Object.keys(ch).map(k => o[k]);
  if(b.active !== undefined && (b.active ? 1 : 0) !== Number(cur[0].active)){ set.push('active = ?'); vals.push(b.active ? 1 : 0); ch.active = { from: !!Number(cur[0].active), to: !!b.active }; }
  if(!set.length) return res.json({ ok: true, unchanged: true });
  set.push('updated_at = ?', 'updated_by = ?'); vals.push(Date.now(), req.user.name, id);
  await pool.query('UPDATE est_gcs SET ' + set.join(', ') + ' WHERE id = ?', vals);
  await gcHistory(id, req.user, ch.active && Object.keys(ch).length === 1 ? (ch.active.to ? 'on' : 'off') : 'update', ch);
  await audit(req.user, 'crm.edit', 'gc', id, ch, req.ip);
  res.json({ ok: true });
}));

module.exports = router;
