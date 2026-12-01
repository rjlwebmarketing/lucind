// New people sign in with their company Google account before anyone has set up their role. That is not a failure to hide:
// it is a request for access. We keep one request per address, tell the Builder and Owner (toast + e-mail), and the People screen
// shows it with "Set up access". Nothing here lets the person in; only a person in Users & Access can do that.
const pool = require('../config/db');
const { notify, resolveKind } = require('./notify');
const { sendMail } = require('./mailer');

const APP_URL = () => process.env.APP_URL || 'https://go.lucasindustrial.us';

// Called when a verified company Google account has no user record. Returns { status, isNew }.
async function record(email, name){
  const now = Date.now(); email = String(email).toLowerCase();
  const [rows] = await pool.query('SELECT * FROM access_requests WHERE email = ?', [email]); const r = rows[0];
  if(r && r.status === 'pending'){ await pool.query('UPDATE access_requests SET last_seen = ?, attempts = attempts + 1, name = ? WHERE id = ?', [now, name || r.name, r.id]); return { status: 'pending', isNew: false }; }
  if(r && r.status === 'declined'){ await pool.query('UPDATE access_requests SET last_seen = ?, attempts = attempts + 1 WHERE id = ?', [now, r.id]); return { status: 'declined', isNew: false }; }
  // First time ever, or approved earlier but the person's account no longer exists: a fresh request.
  if(r) await pool.query("UPDATE access_requests SET status = 'pending', first_seen = ?, last_seen = ?, attempts = 1, name = ?, decided_by = NULL, decided_at = NULL WHERE id = ?", [now, now, name || r.name, r.id]);
  else await pool.query("INSERT INTO access_requests (email, name, status, first_seen, last_seen, attempts) VALUES (?, ?, 'pending', ?, ?, 1)", [email, name || '', now, now]);
  return { status: 'pending', isNew: true };
}

// Tell the people who can act on it. Best effort: a failed e-mail never blocks the person's sign-in attempt.
async function alertNew(email, name){
  const who = (name ? name + ' ' : '') + '(' + email + ')';
  await notify({ kind: 'access_request', text: who + ' signed in with Google and is waiting for access.', route: '/admin/users', toPane: 'admin.users', toLevel: 'write' });
  try{
    const [admins] = await pool.query("SELECT email FROM users WHERE status = 'active' AND role_key IN ('builder', 'owner')");
    const text = who + ' just signed in to Lucas Industrial Go with their company Google account, but has no access yet.\n\nTo let them in: open ' + APP_URL() + '/admin/users, find "Waiting for access", and choose "Set up access" to give them their role(s). If you do not know this person, choose Decline.\n\nLucas Industrial Go';
    for(const a of admins) await sendMail({ to: a.email, subject: 'Access request: ' + (name || email), text });
  }catch(e){ console.error('[access] alert e-mail failed', e.message); }
}

// Someone was set up (or the request declined): the request is closed; clear the toast once nothing is left waiting.
async function close(email, status, byId){
  await pool.query("UPDATE access_requests SET status = ?, decided_by = ?, decided_at = ? WHERE email = ? AND status = 'pending'", [status, byId || null, Date.now(), String(email).toLowerCase()]);
  const [left] = await pool.query("SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'");
  if(!Number(left[0].n)) await resolveKind('access_request');
}
module.exports = { record, alertNew, close };
