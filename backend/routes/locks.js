// Edit locks: the small API the pages use to say "I'm editing this bid / project", keep it alive, hand it over, or (Owner / Builder) ask for it or take it.
const express = require('express');
const pool = require('../config/db');
const { requireAuth, blockUntilPasswordChanged } = require('../lib/auth');
const editlock = require('../lib/editlock');
const handoff = require('../lib/handoff');
const router = express.Router();
router.use(requireAuth, blockUntilPasswordChanged);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { console.error('[locks]', e); res.status(500).json({ error: 'server_error' }); });

// May this person change this record at all (ignoring who has it open right now)?
async function mayEdit(req, kind, rec){
  const ownerish = editlock.isOwnerish(req.user), p = req.perms || {};
  if(kind === 'bid'){
    if(!p['estimator.estimates'] || p['estimator.estimates'] !== 'write') return false;
    const [r] = await pool.query('SELECT owner_id FROM est_bids WHERE id = ?', [Number(rec) || 0]);
    if(!r.length) return false;
    return ownerish || r[0].owner_id == null || Number(r[0].owner_id) === Number(req.user.id);
  }
  if(kind === 'project'){
    if(p['pm.projects'] !== 'write') return false;
    if(ownerish) return true;
    const { board } = await handoff.readBoard();
    const pr = (board.projects || []).find(x => String(x.id) === String(rec));
    if(!pr) return false;
    return !!pr.pmUserId && Number(pr.pmUserId) === Number(req.user.id);   // a project with no PM yet is the Owner's / Builder's to assign; no PM can edit it
  }
  return false;
}
const pick = req => { const kind = String((req.body && req.body.kind) || ''), rec = String((req.body && req.body.id) || '').slice(0, 80); return editlock.KINDS.includes(kind) && rec ? { kind, rec } : null; };

router.post('/acquire', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' });
  if(!(await mayEdit(req, k.kind, k.rec))) return res.json({ ok: false, viewOnly: true });
  res.json(await editlock.acquire(k.kind, k.rec, req.user)); }));
router.post('/beat', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' });
  if(!(await mayEdit(req, k.kind, k.rec))) return res.json({ ok: false, viewOnly: true });
  res.json(await editlock.beat(k.kind, k.rec, req.user)); }));
router.post('/release', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' }); res.json(await editlock.release(k.kind, k.rec, req.user)); }));
router.post('/handover', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' }); res.json(await editlock.handover(k.kind, k.rec, req.user)); }));
router.post('/decline', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' }); res.json(await editlock.decline(k.kind, k.rec, req.user)); }));
// Owner / Builder only
router.post('/ask', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' });
  if(!editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'owner_only' }); res.json(await editlock.ask(k.kind, k.rec, req.user)); }));
router.post('/take', wrap(async (req, res) => { const k = pick(req); if(!k) return res.status(400).json({ error: 'bad_request' });
  if(!editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'owner_only' }); res.json(await editlock.transfer(k.kind, k.rec, req.user)); }));
// Project Managers a project can be assigned to (Owner / Builder, to fill the "Assigned PM" list).
router.get('/pms/list', wrap(async (req, res) => {
  if(!editlock.isOwnerish(req.user)) return res.status(403).json({ error: 'owner_only' });
  const [r] = await pool.query("SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND u.role_key <> 'builder' AND u.id NOT IN (SELECT user_id FROM user_roles WHERE role_key = 'builder') AND (u.role_key = 'pm' OR u.id IN (SELECT user_id FROM user_roles WHERE role_key = 'pm')) ORDER BY u.name");
  res.json({ pms: r.map(x => ({ id: Number(x.id), name: x.name })) });
}));
// Who has what open right now (for the "Adam is editing" tags in lists). Anyone signed in may see this; it carries names and times only.
router.get('/:kind', wrap(async (req, res) => { if(!editlock.KINDS.includes(req.params.kind)) return res.status(400).json({ error: 'bad_request' }); res.json({ locks: await editlock.list(req.params.kind) }); }));
module.exports = router;
