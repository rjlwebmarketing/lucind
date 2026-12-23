const express = require('express');
const pool = require('../config/db');
const { requireAuth, requirePerm, blockUntilPasswordChanged, revokeSessions } = require('../lib/auth');
const { hashPassword, randomPassword, passwordProblem } = require('../lib/password');
const { newToken, sha256 } = require('../lib/tokens');
const { SECTIONS, PANE_KEYS, LEVELS, BUILDER_ONLY } = require('../lib/catalog');
const { audit } = require('../lib/audit');
const google = require('../lib/googleSignin');
const access = require('../lib/accessRequests');
const { sendMail, resetEmail } = require('../lib/mailer');
const { USERNAME_RE, usernameFromEmail, freeUsername } = require('../lib/schema');

const router = express.Router();
router.use(requireAuth, blockUntilPasswordChanged);
const R = requirePerm('admin.users', 'read'), W = requirePerm('admin.users', 'write');
const emailOk = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 190;
const wrap = fn => async (req, res) => { try{ await fn(req, res); }catch(e){ console.error('[admin]', e); res.status(500).json({ error: 'server_error' }); } };

async function sendInvite(u, ip, by){
  const token = newToken(), now = Date.now();
  await pool.query('INSERT INTO password_resets (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', [sha256(token), u.id, 'invite', now, now + 72 * 3600 * 1000]);
  const link = (process.env.APP_URL || 'https://go.lucasindustrial.us') + '/reset?token=' + token;
  const m = resetEmail({ name: u.name, link, hours: 72, invite: true, username: u.username });
  await sendMail({ to: u.email, subject: m.subject, text: m.text, html: m.html });
  await audit(by, 'user.invite_sent', 'user', u.id, null, ip);
}
const shape = (u, ov, extra) => ({ id: Number(u.id), username: u.username || null, email: u.email, name: u.name, role: u.role_key, extraRoles: extra || [], status: u.status, authMode: u.auth_mode === 'google' ? 'google' : 'both', googleLinked: !!u.google_sub, mustChangePassword: !!u.must_change_password, lastLoginAt: u.last_login_at == null ? null : Number(u.last_login_at), createdAt: Number(u.created_at), overrides: ov || {} });

const anyOf = (...keys) => (req, res, next) => keys.some(k => req.perms && req.perms[k] && req.perms[k] !== 'none') ? next() : res.status(403).json({ error: 'forbidden' });
router.get('/catalog', anyOf('admin.users', 'builder.roles'), wrap(async (req, res) => {
  const [roles] = await pool.query('SELECT role_key, label, is_system FROM roles ORDER BY role_key');
  res.json({ sections: SECTIONS, levels: LEVELS, roles: roles.map(r => ({ key: r.role_key, label: r.label, system: !!r.is_system })) });
}));

// Extra roles for someone who does more than one job. Never Builder; never the same as the primary role.
async function cleanExtraRoles(list, primary){
  const want = [...new Set((Array.isArray(list) ? list : []).map(String))].filter(k => k !== primary);
  if(want.includes('builder')) return { error: 'forbidden' };
  if(!want.length) return { roles: [] };
  const [rows] = await pool.query('SELECT role_key FROM roles WHERE role_key IN (' + want.map(() => '?').join(',') + ')', want);
  if(rows.length !== want.length) return { error: 'unknown_role' };
  return { roles: want };
}
async function saveExtraRoles(userId, roles){
  await pool.query('DELETE FROM user_roles WHERE user_id = ?', [userId]);
  for(const k of roles) await pool.query('INSERT INTO user_roles (user_id, role_key) VALUES (?, ?)', [userId, k]);
}
// Only an Owner (or the Builder) may hand out the Owner job, or change, turn off or reset an Owner. Otherwise someone with only the Admin job could make themselves Owner.
const isOwnerish = u => !!u && (u.role_key === 'builder' || (u.roles || [u.role_key]).includes('owner'));
async function rolesOf(u){ const [x] = await pool.query('SELECT role_key FROM user_roles WHERE user_id = ?', [u.id]); return [u.role_key].concat(x.map(r => r.role_key)); }
async function ownerGuard(req, target){ if(isOwnerish(req.user)) return false; return (await rolesOf(target)).includes('owner'); }
router.get('/users', R, wrap(async (req, res) => {
  const [us] = await pool.query('SELECT * FROM users ORDER BY id');
  const [ov] = await pool.query('SELECT user_id, perm_key, level FROM user_permissions');
  const by = {}; ov.forEach(o => { (by[o.user_id] = by[o.user_id] || {})[o.perm_key] = o.level; });
  const [xr] = await pool.query('SELECT user_id, role_key FROM user_roles');
  const ex = {}; xr.forEach(x => { (ex[x.user_id] = ex[x.user_id] || []).push(x.role_key); });
  res.json({ users: us.map(u => shape(u, by[u.id], ex[u.id])) });
}));

// Create a person. mode 'invite' emails a link; mode 'temp' returns a one-time temporary password to hand over.
router.post('/users', W, wrap(async (req, res) => {
  const b = req.body || {}, email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim();
  if(!emailOk(email) || !name) return res.status(400).json({ error: 'name_and_valid_email_required' });
  const [role] = await pool.query('SELECT role_key FROM roles WHERE role_key = ?', [b.role]);
  if(!role.length) return res.status(400).json({ error: 'unknown_role' });
  if(b.role === 'builder' && req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  const xr = await cleanExtraRoles(b.extraRoles, b.role); if(xr.error) return res.status(xr.error === 'forbidden' ? 403 : 400).json({ error: xr.error });
  if((b.role === 'owner' || xr.roles.includes('owner')) && !isOwnerish(req.user)) return res.status(403).json({ error: 'owner_only' });
  const [dupe] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
  if(dupe.length) return res.status(409).json({ error: 'email_in_use' });
  let username = String(b.username || '').trim().toLowerCase();
  if(username){ if(!USERNAME_RE.test(username)) return res.status(400).json({ error: 'bad_username' }); const [d2] = await pool.query('SELECT id FROM users WHERE username = ?', [username]); if(d2.length) return res.status(409).json({ error: 'username_in_use' }); }
  else username = await freeUsername(usernameFromEmail(email));
  // Google is the way in. A password is an exception only the Builder can grant (someone with no company Google account), and the Builder's own account always keeps one.
  const isBuilder = req.user.role_key === 'builder';
  if(b.authMode === 'both' && b.role !== 'builder' && !isBuilder) return res.status(403).json({ error: 'builder_only_password' });
  const authMode = (b.role === 'builder' || (b.authMode === 'both' && isBuilder)) ? 'both' : 'google';
  if(authMode === 'google' && !email.endsWith('@' + google.domain())) return res.status(409).json({ error: 'needs_company_email' });
  const temp = authMode !== 'google' && b.mode === 'temp' ? randomPassword() : null;
  const [ins] = await pool.query('INSERT INTO users (email, username, name, role_key, status, password_hash, must_change_password, auth_mode, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [email, username, name, b.role, 'active', temp ? await hashPassword(temp) : null, authMode === 'google' ? 0 : 1, authMode, Date.now(), req.user.id]);
  const u = { id: ins.insertId, email, username, name, role_key: b.role };
  await saveExtraRoles(u.id, xr.roles);
  await audit(req.user, 'user.create', 'user', u.id, { email, username, name, role: b.role, extraRoles: xr.roles, authMode }, req.ip);
  if(!temp && authMode !== 'google') await sendInvite(u, req.ip, req.user);
  try{ await access.close(email, 'approved', req.user.id); }catch(e){ console.error('[access] close failed', e.message); }
  res.json({ id: Number(u.id), username, temporaryPassword: temp, authMode });
}));

// People who signed in with a company Google account before anyone set them up.
router.get('/access-requests', R, wrap(async (req, res) => {
  const [rows] = await pool.query("SELECT id, email, name, first_seen, last_seen, attempts FROM access_requests WHERE status = 'pending' ORDER BY first_seen");
  res.json({ requests: rows.map(r => ({ id: Number(r.id), email: r.email, name: r.name, firstSeen: Number(r.first_seen), lastSeen: Number(r.last_seen), attempts: Number(r.attempts) })) });
}));
router.post('/access-requests/:id/decline', W, wrap(async (req, res) => {
  const [rows] = await pool.query("SELECT * FROM access_requests WHERE id = ? AND status = 'pending'", [Number(req.params.id)]); const r = rows[0];
  if(!r) return res.status(404).json({ error: 'not_found' });
  await access.close(r.email, 'declined', req.user.id);
  await audit(req.user, 'access.decline', 'user', null, { email: r.email }, req.ip);
  res.json({ ok: true });
}));

router.patch('/users/:id', W, wrap(async (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(u.role_key === 'builder' && req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(!isOwnerish(req.user) && (b.role === 'owner' || (Array.isArray(b.extraRoles) && b.extraRoles.includes('owner')))) return res.status(403).json({ error: 'owner_only' });
  const sets = [], vals = [], changed = {};
  if(b.name !== undefined){ const n = String(b.name).trim(); if(!n) return res.status(400).json({ error: 'name_required' }); sets.push('name = ?'); vals.push(n); changed.name = n; }
  if(b.email !== undefined){
    const e = String(b.email).trim().toLowerCase(); if(!emailOk(e)) return res.status(400).json({ error: 'bad_email' });
    const [d] = await pool.query('SELECT id FROM users WHERE email = ? AND id <> ?', [e, id]); if(d.length) return res.status(409).json({ error: 'email_in_use' });
    sets.push('email = ?'); vals.push(e); changed.email = e;
  }
  if(b.username !== undefined){
    const un = String(b.username).trim().toLowerCase(); if(!USERNAME_RE.test(un)) return res.status(400).json({ error: 'bad_username' });
    const [d] = await pool.query('SELECT id FROM users WHERE username = ? AND id <> ?', [un, id]); if(d.length) return res.status(409).json({ error: 'username_in_use' });
    sets.push('username = ?'); vals.push(un); changed.username = un; changed.revokeSessions = false;
  }
  if(b.role !== undefined){
    const [r] = await pool.query('SELECT role_key FROM roles WHERE role_key = ?', [b.role]); if(!r.length) return res.status(400).json({ error: 'unknown_role' });
    if((b.role === 'builder' || u.role_key === 'builder') && req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
    if(u.role_key === 'builder' && b.role !== 'builder'){ const [c] = await pool.query("SELECT COUNT(*) AS c FROM users WHERE role_key = 'builder' AND status = 'active'"); if(Number(c[0].c) <= 1) return res.status(409).json({ error: 'last_builder' }); }
    sets.push('role_key = ?'); vals.push(b.role); changed.role = b.role;
  }
  if(b.authMode !== undefined){
    if(req.user.role_key !== 'builder') return res.status(403).json({ error: 'builder_only_password' });
    const am = b.authMode === 'google' ? 'google' : 'both', roleNow = b.role !== undefined ? b.role : u.role_key;
    if(am === 'google' && roleNow === 'builder') return res.status(409).json({ error: 'builder_keeps_password' });
    if(am === 'google' && !String(changed.email || u.email).toLowerCase().endsWith('@' + google.domain())) return res.status(409).json({ error: 'needs_company_email' });
    if(am !== u.auth_mode){ sets.push('auth_mode = ?'); vals.push(am); changed.authMode = am; }
  }
  if((changed.authMode || u.auth_mode) === 'google' && changed.email && !changed.email.endsWith('@' + google.domain())) return res.status(409).json({ error: 'needs_company_email' });
  if(b.role === 'builder' && u.auth_mode === 'google' && b.authMode === undefined){ sets.push("auth_mode = 'both'"); changed.authMode = 'both'; }
  if(b.extraRoles !== undefined){
    if(u.role_key === 'builder') return res.status(409).json({ error: 'builder_is_always_full_access' });
    const xr = await cleanExtraRoles(b.extraRoles, b.role !== undefined ? b.role : u.role_key); if(xr.error) return res.status(xr.error === 'forbidden' ? 403 : 400).json({ error: xr.error });
    await saveExtraRoles(id, xr.roles); changed.extraRoles = xr.roles; changed.rolesChanged = true;
  }
  if(!sets.length && !changed.rolesChanged){ return res.json({ ok: true }); }
  delete changed.revokeSessions;
  if(sets.length) await pool.query('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?', vals.concat([id]));
  if(changed.role || changed.rolesChanged) await revokeSessions(id);
  delete changed.rolesChanged;
  await audit(req.user, 'user.update', 'user', id, changed, req.ip);
  res.json({ ok: true });
}));

// Builder only: move everyone who has a company Google address (and is not a Builder) to Google only, in one step.
router.post('/users/bulk-google', W, wrap(async (req, res) => {
  if(req.user.role_key !== 'builder') return res.status(403).json({ error: 'builder_only_password' });
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0), dom = google.domain();
  let switched = 0; const skipped = [];
  for(const id of ids){
    const [r] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = r[0];
    if(!u || u.auth_mode === 'google') continue;
    if(u.role_key === 'builder' || !String(u.email).toLowerCase().endsWith('@' + dom)){ skipped.push(u.name); continue; }
    await pool.query("UPDATE users SET auth_mode = 'google' WHERE id = ?", [id]); switched++;
  }
  await audit(req.user, 'user.bulk_google', 'user', null, { switched, skipped: skipped.length }, req.ip);
  res.json({ ok: true, switched, skipped });
}));

// How much open work a person still holds (shown before turning them off, so it can be moved first from Owner > Project Managers / Estimators).
router.get('/users/:id/open-work', W, wrap(async (req, res) => {
  const id = Number(req.params.id); let projects = 0, bids = 0;
  try{ const b = (await require('../lib/handoff').readBoard()).board; projects = (b.projects || []).filter(p => p && !p.closed && p.status !== 'Completed' && Number(p.pmUserId) === id).length; }catch(e){}
  try{ const [r] = await pool.query("SELECT COUNT(*) AS c FROM est_bids WHERE owner_id = ? AND deleted_at IS NULL AND merged_into IS NULL AND status IN ('Draft', 'Bidding', 'Won')", [id]); bids = Number(r[0].c) || 0; }catch(e){}
  res.json({ projects, bids });
}));
router.post('/users/:id/disable', W, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(id === Number(req.user.id)) return res.status(409).json({ error: 'cannot_disable_self' });
  if(u.role_key === 'builder'){
    if(req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
    const [c] = await pool.query("SELECT COUNT(*) AS c FROM users WHERE role_key = 'builder' AND status = 'active'"); if(Number(c[0].c) <= 1) return res.status(409).json({ error: 'last_builder' });
  }
  await pool.query("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?", [Date.now(), id]);
  await revokeSessions(id);
  await audit(req.user, 'user.disable', 'user', id, { username: u.username, name: u.name }, req.ip);
  res.json({ ok: true });
}));

router.post('/users/:id/enable', W, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(u.role_key === 'builder' && req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  if(u.status === 'active') return res.json({ ok: true });
  await pool.query("UPDATE users SET status = 'active', disabled_at = NULL, failed_count = 0, locked_until = 0 WHERE id = ?", [id]);
  await audit(req.user, 'user.enable', 'user', id, { username: u.username }, req.ip);
  res.json({ ok: true });
}));

// Builder fallback: set a temporary password, or email a fresh link.
router.post('/users/:id/reset-password', W, wrap(async (req, res) => {
  const id = Number(req.params.id), mode = (req.body && req.body.mode) === 'email' ? 'email' : 'temp';
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(u.role_key === 'builder' && req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  if(u.auth_mode === 'google') return res.status(409).json({ error: 'google_only' });
  if(mode === 'email'){ await sendInvite(u, req.ip, req.user); return res.json({ ok: true }); }
  const temp = randomPassword();
  await pool.query('UPDATE users SET password_hash = ?, must_change_password = 1, failed_count = 0, locked_until = 0 WHERE id = ?', [await hashPassword(temp), id]);
  await revokeSessions(id);
  await audit(req.user, 'user.temp_password', 'user', id, null, req.ip);
  res.json({ ok: true, temporaryPassword: temp });
}));

// Builder only: type a password for someone. They are asked to change it at first sign-in unless mustChange is false.
router.post('/users/:id/set-password', W, wrap(async (req, res) => {
  if(req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  const id = Number(req.params.id), b = req.body || {}, pw = String(b.password || '');
  if(id === req.user.id) return res.status(400).json({ error: 'use_change_password' });
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(u.auth_mode === 'google') return res.status(409).json({ error: 'google_only' });
  // Builder choice: short and simple passwords are allowed here for now (4+ characters).
  if(pw.length < 4) return res.status(400).json({ error: 'weak_password', message: 'Use at least 4 characters.' });
  if(pw.length > 200) return res.status(400).json({ error: 'weak_password', message: 'That password is too long.' });
  const must = b.mustChange === false ? 0 : 1;
  await pool.query('UPDATE users SET password_hash = ?, must_change_password = ?, failed_count = 0, locked_until = 0 WHERE id = ?', [await hashPassword(pw), must, id]);
  await revokeSessions(id);
  await audit(req.user, 'user.password_set', 'user', id, { mustChange: !!must }, req.ip);
  res.json({ ok: true, mustChange: !!must });
}));

// Per-person overrides on top of the role template. body: { perms: { 'pm.dispatch': 'read', 'pm.people': null } } (null removes the override)
router.put('/users/:id/permissions', W, wrap(async (req, res) => {
  const id = Number(req.params.id), perms = (req.body && req.body.perms) || {};
  const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [id]); const u = rows[0];
  if(!u) return res.status(404).json({ error: 'not_found' });
  if(await ownerGuard(req, u)) return res.status(403).json({ error: 'owner_only' });
  if(u.role_key === 'builder') return res.status(409).json({ error: 'builder_is_always_full_access' });
  for(const [k, v] of Object.entries(perms)){ if(!PANE_KEYS.includes(k) || (v !== null && !LEVELS.includes(v))) return res.status(400).json({ error: 'bad_permission', key: k }); }
  if(Object.keys(perms).some(k => BUILDER_ONLY(k) && perms[k] !== null)) return res.status(400).json({ error: 'builder_only_pane' });
  // Only a Builder may grant or change the admin panes and the sensitive panes.
  if(req.user.role_key !== 'builder' && Object.keys(perms).some(k => k.startsWith('admin.') || k.startsWith('sensitive.'))) return res.status(403).json({ error: 'forbidden' });
  for(const [k, v] of Object.entries(perms)){
    await pool.query('DELETE FROM user_permissions WHERE user_id = ? AND perm_key = ?', [id, k]);
    if(v !== null) await pool.query('INSERT INTO user_permissions (user_id, perm_key, level) VALUES (?, ?, ?)', [id, k, v]);
  }
  await audit(req.user, 'user.permissions', 'user', id, perms, req.ip);
  res.json({ ok: true });
}));

router.get('/roles', requirePerm('builder.roles', 'read'), wrap(async (req, res) => {
  const [roles] = await pool.query('SELECT * FROM roles ORDER BY role_key');
  const [rp] = await pool.query('SELECT role_key, perm_key, level FROM role_permissions');
  res.json({ roles: roles.map(r => { const p = {}; PANE_KEYS.forEach(k => { p[k] = 'none'; }); rp.filter(x => x.role_key === r.role_key).forEach(x => { p[x.perm_key] = x.level; }); return { key: r.role_key, label: r.label, system: !!r.is_system, perms: r.role_key === 'builder' ? Object.fromEntries(PANE_KEYS.map(k => [k, 'write'])) : p }; }) });
}));

// Edit a role template (Builder only). Builder's own template is fixed.
router.put('/roles/:key', requirePerm('builder.roles', 'write'), wrap(async (req, res) => {
  if(req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  const key = req.params.key, perms = (req.body && req.body.perms) || {};
  const [r] = await pool.query('SELECT * FROM roles WHERE role_key = ?', [key]);
  if(!r.length) return res.status(404).json({ error: 'not_found' });
  if(key === 'builder') return res.status(409).json({ error: 'builder_template_is_fixed' });
  for(const [k, v] of Object.entries(perms)) if(!PANE_KEYS.includes(k) || !LEVELS.includes(v)) return res.status(400).json({ error: 'bad_permission', key: k });
  if(Object.keys(perms).some(BUILDER_ONLY)) return res.status(400).json({ error: 'builder_only_pane' });
  for(const [k, v] of Object.entries(perms)){
    await pool.query('DELETE FROM role_permissions WHERE role_key = ? AND perm_key = ?', [key, k]);
    await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?, ?, ?)', [key, k, v]);
  }
  await audit(req.user, 'role.update', 'role', key, perms, req.ip);
  res.json({ ok: true });
}));

// Builder-only health page: yes/no and names only. Never returns a secret value.
// Builder-only backup: every table in the database as one JSON file (people, roles, bids, estimates, catalog, contracts, PM board, history...).
// Left out on purpose: live sign-in sessions, password-reset tokens, half-finished upload records and AI draft runs (can be re-run).
// NOT in it: the uploaded files themselves (they live on the server's file storage, not in the database).
const BACKUP_SKIP = new Set(['sessions', 'password_resets', 'media_uploads', 'est_ai_runs']);
router.get('/backup', requirePerm('builder.settings', 'read'), wrap(async (req, res) => {
  if(!req.user || req.user.role_key !== 'builder') return res.status(403).json({ error: 'forbidden' });
  const [tl] = await pool.query('SHOW TABLES');
  const tables = tl.map(r => Object.values(r)[0]).filter(t => /^[A-Za-z0-9_]+$/.test(t) && !BACKUP_SKIP.has(t)).sort();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lucas-go-backup-' + stamp + '.json"');
  const rep = (k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data)) ? { $base64: Buffer.from(v.data).toString('base64') } : v;
  res.write('{"app":"Lucas Go","kind":"backup","createdAt":' + Date.now() + ',"createdBy":' + JSON.stringify(req.user.name || '') + ',"format":1,"tables":{');
  const counts = {};
  for(let i = 0; i < tables.length; i++){
    const t = tables[i]; counts[t] = 0;
    res.write((i ? ',' : '') + JSON.stringify(t) + ':[');
    for(let off = 0; ; off += 500){
      const [rows] = await pool.query('SELECT * FROM `' + t + '` LIMIT 500 OFFSET ' + off);
      if(!rows.length) break;
      res.write((off ? ',' : '') + rows.map(r => JSON.stringify(r, rep)).join(','));
      counts[t] += rows.length;
      if(rows.length < 500) break;
    }
    res.write(']');
  }
  res.write('},"counts":' + JSON.stringify(counts) + '}');
  res.end();
  await audit(req.user, 'backup.download', 'system', 0, counts, req.ip);
}));
router.get('/system', requirePerm('builder.settings', 'read'), wrap(async (req, res) => {
  let db = false; try{ await pool.query('SELECT 1'); db = true; }catch(e){}
  const [uc] = await pool.query("SELECT status, COUNT(*) n FROM users GROUP BY status");
  const env = process.env, has = k => !!(env[k] && String(env[k]).length);
  res.json({
    node: process.version, uptimeSeconds: Math.round(process.uptime()), time: Date.now(),
    database: { ok: db },
    mail: { provider: env.MAIL_PROVIDER || 'console', from: env.MAIL_FROM || null, keySet: has('RESEND_API_KEY'), live: (env.MAIL_PROVIDER || '') === 'resend' && has('RESEND_API_KEY') },
    ai: { keySet: has('ANTHROPIC_API_KEY') },
    google: { oauthConfigured: has('GOOGLE_OAUTH_CLIENT_ID') && has('GOOGLE_OAUTH_CLIENT_SECRET'), driveKeySet: has('DRIVE_TOKEN_KEY'), publicBackendUrl: env.PUBLIC_BACKEND_URL || null },
    app: { appUrl: env.APP_URL || 'https://go.lucasindustrial.us', allowedOrigins: env.ALLOWED_ORIGINS || null },
    users: Object.fromEntries(uc.map(r => [r.status, Number(r.n)]))
  });
}));

router.get('/audit', requirePerm('admin.audit', 'read'), wrap(async (req, res) => {
  const q = req.query || {}, where = [], vals = [];
  if(q.user) { where.push('user_id = ?'); vals.push(Number(q.user)); }
  if(q.action) { where.push('action LIKE ?'); vals.push(String(q.action).replace(/[%_]/g, '') + '%'); }
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
  const [rows] = await pool.query('SELECT * FROM audit_log' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC LIMIT ' + limit, vals);
  res.json({ entries: rows.map(r => ({ id: Number(r.id), at: Number(r.at), userId: r.user_id == null ? null : Number(r.user_id), name: r.user_name, username: r.user_username, email: r.user_email, action: r.action, entityType: r.entity_type, entityId: r.entity_id, detail: r.detail ? (() => { try{ return JSON.parse(r.detail); }catch(e){ return r.detail; } })() : null, ip: r.ip })) });
}));
module.exports = router;
