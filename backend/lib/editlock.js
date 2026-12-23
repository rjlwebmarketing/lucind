// One person edits a record at a time. A lock is a courtesy with teeth: it is kept alive by the page (a beat every ~20 s), frees itself 60 s after the editor leaves,
// and any save from someone else while it is held is refused with 423 + who has it. Nothing is ever deleted by this; it only decides who may save right now.
// The Owner and Builder can ask the editor to hand over (the editor presses "Save and hand over") or take over at once; the old editor's page then goes view-only.
const pool = require('../config/db');
const TTL = 60 * 1000;
const KINDS = ['bid', 'project'];
const isOwnerish = u => !!u && (u.role_key === 'builder' || (u.roles || [u.role_key]).includes('owner'));
// A login that holds BOTH the Estimator and the Project Manager roles (and is not an Owner / Builder). It may delete to the Trash, but never revive and never erase.
// Any login holding the Estimator role (plain or hybrid) that is not an Owner / Builder.
const isEstimatorRole = u => !!u && !isOwnerish(u) && (u.roles || [u.role_key]).includes('estimator');
const isHybrid = u => !!u && !isOwnerish(u) && (u.roles || [u.role_key]).includes('estimator') && (u.roles || [u.role_key]).includes('pm');

async function ensure(){
  await pool.query(`CREATE TABLE IF NOT EXISTS edit_locks (
    kind VARCHAR(12) NOT NULL, rec VARCHAR(80) NOT NULL,
    user_id BIGINT NOT NULL, user_name VARCHAR(120) NOT NULL, since BIGINT NOT NULL, beat BIGINT NOT NULL,
    ask_user_id BIGINT NULL, ask_name VARCHAR(120) NULL, ask_at BIGINT NULL,
    PRIMARY KEY (kind, rec)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
const shape = r => r && ({ userId: Number(r.user_id), name: r.user_name, since: Number(r.since), beat: Number(r.beat), ask: r.ask_user_id ? { userId: Number(r.ask_user_id), name: r.ask_name, at: Number(r.ask_at) } : null });
async function current(kind, rec){
  const [r] = await pool.query('SELECT * FROM edit_locks WHERE kind = ? AND rec = ?', [kind, String(rec)]);
  if(!r.length) return null;
  if(Date.now() - Number(r[0].beat) > TTL){ await pool.query('DELETE FROM edit_locks WHERE kind = ? AND rec = ? AND beat = ?', [kind, String(rec), r[0].beat]); return null; }
  return r[0];
}
// Someone ELSE holds a live lock? -> their lock (shaped), else null. Used to refuse a save.
async function blockedBy(kind, rec, user){
  const c = await current(kind, rec); return c && Number(c.user_id) !== Number(user.id) ? shape(c) : null;
}
async function acquire(kind, rec, user){
  const c = await current(kind, rec), now = Date.now();
  if(c && Number(c.user_id) !== Number(user.id)) return { ok: false, holder: shape(c) };
  if(c){ await pool.query('UPDATE edit_locks SET beat = ? WHERE kind = ? AND rec = ?', [now, kind, String(rec)]); return { ok: true, lock: shape(Object.assign({}, c, { beat: now })) }; }
  await pool.query('INSERT INTO edit_locks (kind, rec, user_id, user_name, since, beat) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), user_name = VALUES(user_name), since = VALUES(since), beat = VALUES(beat), ask_user_id = NULL, ask_name = NULL, ask_at = NULL', [kind, String(rec), user.id, user.name, now, now]);
  return { ok: true, lock: { userId: Number(user.id), name: user.name, since: now, beat: now, ask: null } };
}
async function beat(kind, rec, user){
  const c = await current(kind, rec);
  if(!c) return acquire(kind, rec, user);   // it expired while the page was asleep: take it again if nobody else did
  if(Number(c.user_id) !== Number(user.id)) return { ok: false, holder: shape(c) };   // taken over
  await pool.query('UPDATE edit_locks SET beat = ? WHERE kind = ? AND rec = ?', [Date.now(), kind, String(rec)]);
  return { ok: true, lock: shape(c) };
}
async function release(kind, rec, user){ await pool.query('DELETE FROM edit_locks WHERE kind = ? AND rec = ? AND user_id = ?', [kind, String(rec), user.id]); return { ok: true }; }
async function ask(kind, rec, user){
  const c = await current(kind, rec); if(!c) return acquire(kind, rec, user);   // nobody is editing: it is yours
  if(Number(c.user_id) === Number(user.id)) return { ok: true, lock: shape(c) };
  await pool.query('UPDATE edit_locks SET ask_user_id = ?, ask_name = ?, ask_at = ? WHERE kind = ? AND rec = ?', [user.id, user.name, Date.now(), kind, String(rec)]);
  return { ok: false, asked: true, holder: shape(Object.assign({}, c, { ask_user_id: user.id, ask_name: user.name, ask_at: Date.now() })) };
}
async function transfer(kind, rec, user){
  const now = Date.now();
  await pool.query('REPLACE INTO edit_locks (kind, rec, user_id, user_name, since, beat) VALUES (?, ?, ?, ?, ?, ?)', [kind, String(rec), user.id, user.name, now, now]);
  return { ok: true, lock: { userId: Number(user.id), name: user.name, since: now, beat: now, ask: null } };
}
// The holder agrees: the lock moves to whoever asked.
async function handover(kind, rec, user){
  const c = await current(kind, rec); if(!c || Number(c.user_id) !== Number(user.id) || !c.ask_user_id) return { ok: false };
  const now = Date.now();
  await pool.query('UPDATE edit_locks SET user_id = ?, user_name = ?, since = ?, beat = ?, ask_user_id = NULL, ask_name = NULL, ask_at = NULL WHERE kind = ? AND rec = ?', [c.ask_user_id, c.ask_name, now, now, kind, String(rec)]);
  return { ok: true };
}
// The holder says "not yet": the ask is cleared.
async function decline(kind, rec, user){ await pool.query('UPDATE edit_locks SET ask_user_id = NULL, ask_name = NULL, ask_at = NULL WHERE kind = ? AND rec = ? AND user_id = ?', [kind, String(rec), user.id]); return { ok: true }; }
async function list(kind){
  const [r] = await pool.query('SELECT * FROM edit_locks WHERE kind = ? AND beat > ?', [kind, Date.now() - TTL]);
  return r.map(x => Object.assign({ rec: x.rec }, shape(x)));
}
module.exports = { ensure, current, blockedBy, acquire, beat, release, ask, transfer, handover, decline, list, isOwnerish, isHybrid, isEstimatorRole, KINDS, TTL };
