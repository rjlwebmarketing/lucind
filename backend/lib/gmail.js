// Sends mail through the company's Google Workspace as a real person (the PM who clicked send), using a service account with
// domain-wide delegation limited to the gmail.send permission. No password or personal login is stored anywhere.
//   GMAIL_SERVICE_ACCOUNT_JSON  the service-account key file contents (Railway variable)
//   MAIL_DOMAIN                 only addresses at this domain can be sent as (default lucasindustrial.us)
//   GO_INBOX_EMAIL              the company inbox that is copied (BCC) on every send; nothing is copied until this is set
const crypto = require('crypto');
const TOKEN_URL = 'https://oauth2.googleapis.com/token', SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;
let cfg; const tokens = new Map();
class MailError extends Error { constructor(code, message){ super(message || code); this.code = code; } }

function config(){
  if(cfg !== undefined) return cfg;
  cfg = null; const raw = process.env.GMAIL_SERVICE_ACCOUNT_JSON; if(!raw) return cfg;
  try{ const j = JSON.parse(raw); if(!j.client_email || !j.private_key) throw new Error('missing client_email or private_key'); cfg = { email: j.client_email, key: String(j.private_key).replace(/\\n/g, '\n') }; }
  catch(e){ console.error('[gmail] GMAIL_SERVICE_ACCOUNT_JSON is not usable:', e.message); }
  return cfg;
}
const enabled = () => !!config();
const domain = () => String(process.env.MAIL_DOMAIN || 'lucasindustrial.us').toLowerCase();
const allowedSender = e => EMAIL_RE.test(String(e || '')) && String(e).toLowerCase().endsWith('@' + domain());
const goInbox = () => { const g = String(process.env.GO_INBOX_EMAIL || '').trim().toLowerCase(); return EMAIL_RE.test(g) ? g : ''; };
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const clean = s => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();     // never let a header carry a line break
const word = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
const addr = (name, email) => (name ? word(clean(name).replace(/["<>]/g, '')) + ' ' : '') + '<' + email + '>';

async function accessToken(user){
  const c = config(); if(!c) throw new MailError('not_configured');
  const hit = tokens.get(user); if(hit && hit.exp > Date.now() + 60000) return hit.tok;
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })), claims = b64u(JSON.stringify({ iss: c.email, sub: user, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.createSign('RSA-SHA256').update(head + '.' + claims).sign(c.key));
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claims + '.' + sig });
  const j = await r.json().catch(() => ({}));
  if(!r.ok || !j.access_token){
    console.error('[gmail] token refused for', user, r.status, j.error, j.error_description);
    if(j.error === 'unauthorized_client') throw new MailError('not_approved', 'Google has not approved sending for this app yet.');
    if(j.error === 'invalid_grant') throw new MailError('bad_sender', 'Google would not let the app send as ' + user + '.');
    throw new MailError('token_failed', 'Could not get permission from Google.');
  }
  tokens.set(user, { tok: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 });
  return j.access_token;
}

const wrap76 = t => Buffer.from(String(t || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
function buildMime({ fromName, from, to, bcc, subject, text, html }){
  const head = ['From: ' + addr(fromName, from), 'To: ' + to, bcc.length ? 'Bcc: ' + bcc.join(', ') : null, 'Subject: ' + word(clean(subject)), 'MIME-Version: 1.0'].filter(x => x !== null);
  if(!html) return head.concat(['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(text)]).join('\r\n');
  // Both versions go out: mail apps that cannot show the branded one fall back to the plain text.
  const bd = 'go_' + crypto.randomBytes(12).toString('hex');
  return head.concat(['Content-Type: multipart/alternative; boundary="' + bd + '"', '',
    '--' + bd, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(text),
    '--' + bd, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(html),
    '--' + bd + '--', '']).join('\r\n');
}

// from = the sender's own company address. The company inbox and the sender are copied (BCC) so the thread is on record.
async function sendAs({ from, fromName, to, subject, text, html }){
  if(!config()) throw new MailError('not_configured');
  if(!allowedSender(from)) throw new MailError('bad_sender', 'Only company addresses (@' + domain() + ') can send from here.');
  if(!EMAIL_RE.test(String(to || ''))) throw new MailError('bad_recipient', 'There is no valid email on file for this sub.');
  const f = from.toLowerCase(), t = String(to).trim().toLowerCase(), bcc = Array.from(new Set([goInbox(), f].filter(x => x && x !== t)));
  const raw = b64u(buildMime({ fromName, from: f, to: t, bcc, subject, text, html }));
  const tok = await accessToken(f);
  const r = await fetch(SEND_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) });
  const j = await r.json().catch(() => ({}));
  if(!r.ok){ console.error('[gmail] send failed', r.status, JSON.stringify(j).slice(0, 300)); if(r.status === 401) tokens.delete(f); throw new MailError('send_failed', 'Google did not accept the message.'); }
  return { ok: true, id: j.id || null, bcc };
}
module.exports = { enabled, sendAs, allowedSender, goInbox, buildMime, MailError, _reset(){ cfg = undefined; tokens.clear(); } };
