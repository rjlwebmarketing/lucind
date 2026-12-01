// Sign in with Google: check the signed token Google hands the browser, entirely on the server.
// Nothing here trusts the browser: signature (Google's public keys), issuer, audience (our client ID), expiry,
// verified email, and that the account belongs to the company Workspace domain.
const crypto = require('crypto');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const SKEW_S = 60;                      // allow a minute of clock difference
let cache = { keys: null, at: 0 };

// Google's current public keys, cached for an hour (and re-read once if a token names a key we do not have).
async function fetchKeys(force){
  const now = Date.now();
  if(!force && cache.keys && now - cache.at < 3600 * 1000) return cache.keys;
  const r = await fetch(CERTS_URL);
  if(!r.ok) throw new Error('certs_http_' + r.status);
  const j = await r.json();
  cache = { keys: j.keys || [], at: now };
  return cache.keys;
}

const clientId = () => String(process.env.GOOGLE_SIGNIN_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
const domain = () => String(process.env.GOOGLE_ALLOWED_DOMAIN || 'lucasindustrial.us').trim().toLowerCase().replace(/^@/, '');
const enabled = () => !!clientId() && !!domain();

const b64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Returns { ok: true, email, name, sub } or { ok: false, reason }. Reasons: not_configured, malformed, bad_signature,
// bad_issuer, bad_audience, expired, email_not_verified, wrong_domain, keys_unavailable.
async function verifyGoogleToken(idToken, opts){
  const o = opts || {};
  const cid = o.clientId || clientId(), dom = (o.domain || domain()), getKeys = o.getKeys || fetchKeys, nowMs = o.now || Date.now();
  if(!cid || !dom) return { ok: false, reason: 'not_configured' };
  const parts = String(idToken || '').split('.');
  if(parts.length !== 3 || parts.some(p => !p)) return { ok: false, reason: 'malformed' };
  let header, payload;
  try{ header = JSON.parse(b64u(parts[0]).toString('utf8')); payload = JSON.parse(b64u(parts[1]).toString('utf8')); }catch(e){ return { ok: false, reason: 'malformed' }; }
  if(header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'malformed' };

  let keys;
  try{
    keys = await getKeys(false);
    if(!keys.find(k => k.kid === header.kid)) keys = await getKeys(true);
  }catch(e){ return { ok: false, reason: 'keys_unavailable' }; }
  const jwk = keys.find(k => k.kid === header.kid);
  if(!jwk) return { ok: false, reason: 'bad_signature' };
  let good = false;
  try{
    const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    good = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), pub, b64u(parts[2]));
  }catch(e){ good = false; }
  if(!good) return { ok: false, reason: 'bad_signature' };

  if(!ISSUERS.includes(payload.iss)) return { ok: false, reason: 'bad_issuer' };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if(!aud.includes(cid)) return { ok: false, reason: 'bad_audience' };
  const nowS = Math.floor(nowMs / 1000);
  if(typeof payload.exp !== 'number' || payload.exp + SKEW_S < nowS) return { ok: false, reason: 'expired' };
  if(typeof payload.iat === 'number' && payload.iat - SKEW_S > nowS) return { ok: false, reason: 'expired' };
  if(!(payload.email_verified === true || payload.email_verified === 'true')) return { ok: false, reason: 'email_not_verified' };
  const email = String(payload.email || '').trim().toLowerCase();
  // Both checks on purpose: Google's hosted-domain claim AND the address itself.
  if(!email.endsWith('@' + dom) || String(payload.hd || '').toLowerCase() !== dom) return { ok: false, reason: 'wrong_domain' };
  if(!payload.sub) return { ok: false, reason: 'malformed' };
  return { ok: true, email, name: String(payload.name || ''), sub: String(payload.sub) };
}

module.exports = { verifyGoogleToken, enabled, clientId, domain };
