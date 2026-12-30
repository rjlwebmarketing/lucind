// Sub onboarding and compliance links.
//   A PM (anyone with the People screen) makes a link for ONE sub: "onboard" (new sub: details + documents) or "compliance" (update documents).
//   The sub opens it with no login, uploads their business license, W-9 and certificate of insurance, and the AI reads the COI expiration date and the W-9 EIN
//   for the sub to confirm. Everything goes straight onto the sub's record (documents in the sub's own folder, nothing ever overwritten) and is written to the
//   sub's history with the name of the PM who sent the link. The PM gets a notice when the sub finishes.
// The link is the credential: 192 random bits, stored hashed, valid 30 days, usable more than once in that window, touches only that one sub.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pool = require('../config/db');
const { requireAuth, requirePerm, blockUntilPasswordChanged } = require('../lib/auth');
const { audit } = require('../lib/audit');
const { notify } = require('../lib/notify');
const handoff = require('../lib/handoff');
const states = require('../lib/states');
const gmail = require('../lib/gmail');
// Anything shaped like a Social Security number (123-45-6789, 123 45 6789 or nine digits in a row) is refused in text boxes.
const SSN_RE = /(?:^|[^\d])\d{3}[-\s]\d{2}[-\s]\d{4}(?:$|[^\d])|(?:^|[^\d])\d{9}(?:$|[^\d])/;
const SSN_MSG = 'That looks like a Social Security number, so we have not saved it. Remove it and try again.';
const router = express.Router();

const TTL_MS = 30 * 24 * 3600 * 1000;
const DIR = process.env.FILES_DIR || path.join(__dirname, '..', 'data', 'files');
const MAX_BYTES = 12 * 1024 * 1024, MAX_UPLOADS_PER_LINK = 30;
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const wrap = fn => async (req, res) => { try{ await fn(req, res); }catch(e){ console.error('[sublinks]', e); res.status(e.status || 500).json({ error: e.status === 503 ? 'busy' : 'server_error' }); } };
const DOCS = { license: { kind: 'Business License', label: 'business license' }, w9: { kind: 'W-9', label: 'W-9' }, coi: { kind: 'Certificate of Insurance (COI)', label: 'certificate of insurance' } };
const EXT = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif' };
const MAGIC = { pdf: b => b.slice(0, 5).toString() === '%PDF-', jpg: b => b[0] === 0xFF && b[1] === 0xD8, jpeg: b => b[0] === 0xFF && b[1] === 0xD8, png: b => b.slice(1, 4).toString() === 'PNG', heic: b => b.slice(4, 8).toString() === 'ftyp', heif: b => b.slice(4, 8).toString() === 'ftyp' };
const extOf = n => (String(n).split('.').pop() || '').toLowerCase();
const cleanName = n => String(n || 'document').replace(/[\\/\u0000-\u001f]/g, '_').replace(/\.\./g, '_').slice(0, 120) || 'document';
const iso = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T12:00:00Z'));

// ---- tiny rate limiter (per address) ----
const win = new Map();
const hit = (name, key, max, ms) => { const now = Date.now(), k = name + ':' + key, l = (win.get(k) || []).filter(t => now - t < ms); if(l.length >= max){ win.set(k, l); return false; } l.push(now); win.set(k, l); return true; };
setInterval(() => { const now = Date.now(); for(const [k, l] of win){ const f = l.filter(t => now - t < 3600000); f.length ? win.set(k, f) : win.delete(k); } }, 600000).unref();

// Short, easy-to-read link codes: 7 characters, no look-alikes (no 0/O, 1/l/I). Older long links keep working.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const makeCode = () => { let c = ''; while(c.length < 7){ const b = crypto.randomBytes(1)[0]; if(b < 228) c += CODE_CHARS[b % CODE_CHARS.length]; } return c; };   // 228 = 57*4, so every character is equally likely
async function newCode(){ for(let i = 0; i < 8; i++){ const c = makeCode(); const [r] = await pool.query('SELECT 1 FROM sub_links WHERE token_hash = ?', [sha256(c)]); if(!r.length) return c; } throw new Error('could not make a link code'); }
async function event(personId, kind, text, o){ o = o || {};
  try{ await pool.query('INSERT INTO person_events (at, person_id, kind, text, user_id, user_name, via_link, file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [Date.now(), String(personId), kind, String(text).slice(0, 500), o.userId || null, o.userName ? String(o.userName).slice(0, 120) : null, o.linkId || null, o.fileId || null]); }
  catch(e){ console.error('[sublinks] event failed', e.message); } }
const personOf = (board, id) => (board.people || []).find(p => p && String(p.id) === String(id));
const maskEin = e => { const d = String(e || '').replace(/\D/g, ''); return d.length === 9 ? '**-***' + d.slice(5) : ''; };

// What the AI is asked to read. It only ever returns the date / EIN, and the result is checked here and then confirmed by the sub.
async function readDoc(kind, buf, ext){
  const key = process.env.ANTHROPIC_API_KEY; if(!key || buf.length > 18 * 1048576) return null;
  const type = ext === 'pdf' ? 'document' : /^(jpe?g|png)$/.test(ext) ? 'image' : null; if(!type) return null;
  const media_type = EXT[ext];
  const prompt = kind === 'coi'
    ? 'This should be an insurance certificate (ACORD certificate of liability insurance). Reply with ONLY a JSON object: {"expires": "YYYY-MM-DD" or null, "carrier": "..." or null, "policy_number": "..." or null, "policies": [{"type": "...", "expires": "YYYY-MM-DD"}]}. "policies" lists each policy line on the certificate (general liability, workers compensation, auto, umbrella...) with its expiration date. "expires" is the EARLIEST of those expiration dates. "carrier" is the name of the insurance company on the general liability line (or the first one listed). "policy_number" is the policy number of that same line. Use null when it is not a certificate or a value cannot be read.'
    : kind === 'license'
    ? 'This should be a business or contractor license. Reply with ONLY a JSON object: {"number": "..." or null}. "number" is the license number exactly as printed. Use null when it is not a license or the number cannot be read. Never return a Social Security number.'
    : 'This should be an IRS Form W-9. Reply with ONLY a JSON object: {"tin_type": "ein" or "ssn" or "none", "ein": "NN-NNNNNNN" or null}. tin_type is "ssn" if the taxpayer identification number on the form is written as a Social Security number (three digits, two digits, four digits) or looks like one, "ein" if it is an Employer Identification Number (two digits, seven digits), and "none" if it is blank or unreadable. Give the EIN only when tin_type is "ein". Never return a Social Security number or any of its digits.';
  const model = process.env.AI_CONTRACT_MODEL || (process.env.AI_ALLOWED_MODELS || 'claude-sonnet-4-6').split(',')[0].trim();
  try{
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 500, messages: [{ role: 'user', content: [{ type, source: { type: 'base64', media_type, data: buf.toString('base64') } }, { type: 'text', text: prompt }] }] }) });
    const j = await r.json(); if(!r.ok) throw new Error((j.error && j.error.message) || 'ai_failed');
    const m = /\{[\s\S]*\}/.exec((j.content || []).map(c => c.text || '').join('')); const o = m ? JSON.parse(m[0]) : {};
    if(kind === 'coi'){ const pol = (Array.isArray(o.policies) ? o.policies : []).filter(x => x && iso(x.expires)).slice(0, 8).map(x => ({ type: String(x.type || '').slice(0, 60), expires: x.expires }));
      let ex = iso(o.expires) ? o.expires : null; if(pol.length){ const min = pol.map(x => x.expires).sort()[0]; ex = min; }
      const clean = (v, n) => { v = String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n); return v && !SSN_RE.test(v) ? v : ''; };
      return { expires: ex, policies: pol, carrier: clean(o.carrier, 80), policyNumber: clean(o.policy_number, 60) }; }
    if(kind === 'license'){ const v = String(o.number == null ? '' : o.number).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60); return { number: v && !SSN_RE.test(v) ? v : '' }; }
    const ssn = String(o.tin_type || '').toLowerCase() === 'ssn'; const ein = !ssn && /^\d{2}-\d{7}$/.test(String(o.ein || '')) ? o.ein : null; return { ein, ssn };
  }catch(e){ console.error('[sublinks] read failed', e.message); return null; }
}

// ======================= PUBLIC (the secret link is the credential) =======================
async function linkOf(req, res){
  const ip = String(req.ip || ''); if(!hit('l', ip, 240, 3600000)){ res.status(429).json({ error: 'too_many_requests' }); return null; }
  const t = String(req.query.t || (req.body && req.body.t) || '');   // (a custom header would need a CORS change; the secret rides in the query / body)
  if(t.length < 7 || t.length > 100){ if(!hit('miss', ip, 30, 3600000)){ res.status(429).json({ error: 'too_many_requests' }); return null; } res.status(404).json({ error: 'invalid_link' }); return null; }
  const [rows] = await pool.query('SELECT * FROM sub_links WHERE token_hash = ?', [sha256(t)]);
  const l = rows[0]; if(!l){ if(!hit('miss', ip, 30, 3600000)){ res.status(429).json({ error: 'too_many_requests' }); return null; } res.status(404).json({ error: 'invalid_link' }); return null; }   // wrong guesses are limited much harder than normal use
  if(Number(l.expires_at) < Date.now()){ res.status(410).json({ error: 'link_expired' }); return null; }
  const board = (await handoff.readBoard()).board, p = personOf(board, l.person_id);
  if(!p || p.type !== 'sub'){ res.status(404).json({ error: 'invalid_link' }); return null; }
  return { l, p, board };
}
const licOf = p => Array.from(new Set((Array.isArray(p.licStates) ? p.licStates : []).map(v => states.normState(v)).filter(Boolean)));
const docState = p => { const c = p.compliance || {}; return { license: { has: !!(c.license && c.license.has) }, w9: { has: !!(c.w9 && c.w9.has), ein: maskEin(c.w9 && c.w9.ein) }, coi: { has: !!(c.coi && c.coi.has), expires: (c.coi && c.coi.expires) || '' } }; };
const trackChange = async (l, what) => { const cur = (() => { try{ return JSON.parse(l.changes_json || '[]'); }catch(e){ return []; } })(); if(!cur.includes(what)) cur.push(what); await pool.query('UPDATE sub_links SET changes_json = ? WHERE id = ?', [JSON.stringify(cur), l.id]); l.changes_json = JSON.stringify(cur); };

router.get('/public/form', wrap(async (req, res) => {
  const x = await linkOf(req, res); if(!x) return; const { l, p } = x;
  const skills = Array.isArray(x.board.skills) ? x.board.skills.filter(s => typeof s === 'string').slice(0, 100) : [];
  res.json({ purpose: l.purpose, from: l.created_by_name || 'Lucas Industrial', completed: !!l.completed_at, expiresAt: Number(l.expires_at), skills,
    states: Object.keys(states.NAMES).map(c => ({ code: c, name: states.NAMES[c] })),
    sub: { name: p.name || '', contactName: p.contactName || '', phone: p.phone || '', email: p.email || '', website: p.website || '', address: p.address || '', city: p.city || '', state: p.state || '', teamSize: p.teamSize || 1, crewsAvailable: p.crewsAvailable || 1, skills: p.skills || [], licStates: licOf(p) }, docs: docState(p) });
}));

router.post('/public/doc', express.raw({ type: () => true, limit: '13mb' }), wrap(async (req, res) => {
  const x = await linkOf(req, res); if(!x) return; const { l, p } = x;
  const doc = DOCS[String(req.query.kind || '')]; if(!doc) return res.status(400).json({ error: 'bad_kind' });
  if(Number(l.uploads) >= MAX_UPLOADS_PER_LINK || !hit('up', String(req.ip || ''), 40, 3600000)) return res.status(429).json({ error: 'too_many_uploads' });
  const name = cleanName(req.query.name), ext = extOf(name), body = req.body;
  if(!Buffer.isBuffer(body) || !body.length) return res.status(400).json({ error: 'empty_file' });
  if(body.length > MAX_BYTES) return res.status(413).json({ error: 'file_too_big', maxMb: 12 });
  if(!EXT[ext] || !MAGIC[ext](body)) return res.status(415).json({ error: 'pdf_or_photo_only' });
  // A W-9 that shows a Social Security number is turned away before anything is kept.
  let read = null;
  if(String(req.query.kind) === 'w9'){
    read = await readDoc('w9', body, ext);
    if(read && read.ssn){ await event(p.id, 'rejected', p.name + "'s W-9 was turned away because it showed a Social Security number (not stored). Call or email them for an EIN.", { linkId: l.id }); return res.status(422).json({ error: 'w9_has_ssn' }); }
  }
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const stored = Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex') + '.' + ext;
  await fs.promises.mkdir(DIR, { recursive: true }); await fs.promises.writeFile(path.join(DIR, stored), body, { flag: 'wx' });
  const by = String(p.name || 'Sub').slice(0, 100) + ' (profile link)';
  const [r] = await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)',
    ['person', String(p.id), name, stored, EXT[ext], body.length, sha, doc.kind, 'Sent by the sub through the link from ' + (l.created_by_name || 'Lucas Industrial'), by, Date.now()]);
  const fileId = Number(r.insertId);
  await pool.query('UPDATE sub_links SET uploads = uploads + 1 WHERE id = ?', [l.id]);
  const key = String(req.query.kind);
  await handoff.editBoard(b => { const q = personOf(b, p.id); if(!q) return false; q.compliance = q.compliance || {}; const c = q.compliance[key] = q.compliance[key] || {}; c.has = true; return true; }, 'pre-sublink-doc', 'system');
  await trackChange(l, doc.label);
  await event(p.id, 'doc', p.name + ' uploaded their ' + doc.label + ' through the link sent by ' + (l.created_by_name || 'a PM'), { linkId: l.id, fileId });
  if(key === 'coi') read = await readDoc(key, body, ext);
  // The EIN itself is held server-side until the sub confirms it (the sub only ever sees it masked).
  if(read && read.ein) await pool.query('UPDATE sub_links SET pending_ein = ? WHERE id = ?', [read.ein, l.id]).catch(() => {});
  res.json({ ok: true, fileId, name, read: read ? (key === 'w9' ? { ein: read.ein ? maskEin(read.ein) : null } : read) : null, readOk: !!read && !!(read.expires || read.ein) });
}));

router.post('/public/confirm', express.json({ limit: '10kb' }), wrap(async (req, res) => {
  const x = await linkOf(req, res); if(!x) return; const { l, p } = x, b = req.body || {};
  if(b.kind === 'coi'){
    if(!iso(b.expires)) return res.status(400).json({ error: 'bad_date' });
    await handoff.editBoard(bd => { const q = personOf(bd, p.id); if(!q) return false; q.compliance = q.compliance || {}; q.compliance.coi = Object.assign(q.compliance.coi || {}, { has: true, expires: b.expires }); return true; }, 'pre-sublink-coi', 'system');
    await trackChange(l, 'certificate of insurance'); await event(p.id, 'update', p.name + ' confirmed their certificate of insurance expires ' + b.expires + ', via the link sent by ' + (l.created_by_name || 'a PM'), { linkId: l.id });
    return res.json({ ok: true });
  }
  if(b.kind === 'w9'){
    const pend = l.pending_ein;
    const ein = /^\d{2}-\d{7}$/.test(String(b.ein || '')) ? b.ein : (b.useRead && /^\d{2}-\d{7}$/.test(String(pend || '')) ? pend : null);
    if(!ein) return res.status(400).json({ error: 'bad_ein', message: 'Enter your EIN like 12-3456789.' });
    await handoff.editBoard(bd => { const q = personOf(bd, p.id); if(!q) return false; q.compliance = q.compliance || {}; q.compliance.w9 = Object.assign(q.compliance.w9 || {}, { has: true, ein }); return true; }, 'pre-sublink-w9', 'system');
    await trackChange(l, 'W-9'); await event(p.id, 'update', p.name + ' confirmed their W-9 EIN, via the link sent by ' + (l.created_by_name || 'a PM'), { linkId: l.id });
    return res.json({ ok: true });
  }
  if(b.kind === 'license'){ if(b.number !== undefined){ const num = String(b.number || '').slice(0, 60); await handoff.editBoard(bd => { const q = personOf(bd, p.id); if(!q) return false; q.compliance = q.compliance || {}; q.compliance.license = Object.assign(q.compliance.license || {}, { has: true, number: num }); return true; }, 'pre-sublink-lic', 'system'); } return res.json({ ok: true }); }
  res.status(400).json({ error: 'bad_kind' });
}));

const F = [['name', 120], ['phone', 40], ['email', 120], ['website', 200], ['address', 200], ['contactName', 100]];
router.post('/public/details', express.json({ limit: '20kb' }), wrap(async (req, res) => {
  const x = await linkOf(req, res); if(!x) return; const { l, p } = x, d = (req.body && req.body.data) || {};
  if(d.hp && String(d.hp).trim()) return res.json({ ok: true });
  const patch = {};
  for(const [k, max] of F){ if(d[k] === undefined) continue; if(typeof d[k] !== 'string' || /[\u0000-\u001f]/.test(d[k]) || d[k].length > max) return res.status(400).json({ error: 'bad_field', field: k }); if(SSN_RE.test(d[k])) return res.status(400).json({ error: 'looks_like_ssn', field: k, message: SSN_MSG }); patch[k] = d[k].trim(); }
  if(patch.name !== undefined && !patch.name) return res.status(400).json({ error: 'bad_field', field: 'name', message: 'Enter your company name.' });
  if(patch.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(patch.email)) return res.status(400).json({ error: 'bad_field', field: 'email', message: 'That email address does not look right.' });
  if(patch.phone && !/^[0-9+()\-.\sx]{7,40}$/i.test(patch.phone)) return res.status(400).json({ error: 'bad_field', field: 'phone', message: 'That phone number does not look right.' });
  for(const k of ['teamSize', 'crewsAvailable']){ if(d[k] === undefined) continue; const n = Number(d[k]); if(!Number.isInteger(n) || n < 1 || n > 500) return res.status(400).json({ error: 'bad_field', field: k }); patch[k] = n; }
  if(Array.isArray(d.skills)){ const known = Array.isArray(x.board.skills) ? x.board.skills : []; patch.skills = d.skills.filter(s => typeof s === 'string' && known.includes(s)).slice(0, 60); }
  if(Array.isArray(d.licStates)) patch.licStates = Array.from(new Set(d.licStates.map(v => states.normState(v)).filter(Boolean))).sort();
  const changed = [];
  await handoff.editBoard(b => { const q = personOf(b, p.id); if(!q) return false; let any = false;
    Object.keys(patch).forEach(k => { const before = JSON.stringify(q[k] == null ? '' : q[k]), after = JSON.stringify(patch[k]); if(before !== after){ q[k] = patch[k]; changed.push(k); any = true; } }); return any; }, 'pre-sublink-details', 'system');
  if(changed.length){ await trackChange(l, 'company details'); await event(p.id, 'update', p.name + ' updated their ' + changed.map(k => k === 'licStates' ? 'licensed states' : k === 'contactName' ? 'contact name' : k === 'teamSize' ? 'team size' : k === 'crewsAvailable' ? 'crews' : k).join(', ') + ', via the link sent by ' + (l.created_by_name || 'a PM') + (changed.includes('address') ? ' (the home base on the map still needs a PM check)' : ''), { linkId: l.id }); }
  res.json({ ok: true, changed });
}));

router.post('/public/finish', express.json({ limit: '5kb' }), wrap(async (req, res) => {
  const x = await linkOf(req, res); if(!x) return; const { l, p } = x;
  let list = []; try{ const j = JSON.parse(l.changes_json || '[]'); list = Array.isArray(j) ? j : (j.list || []); }catch(e){}
  const first = !l.completed_at; await pool.query('UPDATE sub_links SET completed_at = ? WHERE id = ?', [Date.now(), l.id]); await pool.query('UPDATE sub_links SET completed_at = ? WHERE person_id = ? AND completed_at IS NULL', [Date.now(), String(p.id)]);   // any other open request for this sub is answered too
  const text = l.purpose === 'onboard' ? p.name + ' finished onboarding.' : p.name + ' updated their ' + (list.filter(s => s !== 'company details').join(' and ') || 'information') + '.';
  await event(p.id, 'completed', l.purpose === 'onboard' ? p.name + ' completed the profile link sent by ' + (l.created_by_name || 'a PM') : p.name + ' finished updating through the link sent by ' + (l.created_by_name || 'a PM') + (list.length ? ' (' + list.join(', ') + ')' : ''), { linkId: l.id });
  if(l.created_by) await notify({ kind: 'sub_link_done', text, route: '/pm?view=people', toUser: Number(l.created_by) });
  res.json({ ok: true, first });
}));

// ======================= STAFF (anyone who can edit People) =======================
router.use(requireAuth, blockUntilPasswordChanged);
const W = requirePerm('pm.people', 'write'), R = requirePerm('pm.people', 'read');
const baseUrl = () => process.env.APP_URL || 'https://go.lucasindustrial.us';


// ---- The email: plain text is what the PM sees and edits; the branded HTML copy is built from that same text ----
const escH = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const URL_ONLY = /^https?:\/\/[^\s<>"]+$/;
const BUTTON_LABEL = asked => asked === 'new onboard info' ? 'Complete your profile' : asked === 'certificate of insurance' ? 'Upload your new certificate' : 'Update your profile';
function renderEmailHtml(text, button){
  const blocks = String(text || '').replace(/\r/g, '').trim().split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  const P = 'margin:0 0 14px;font-size:15px;line-height:1.6;color:#1f2a33';
  let out = '', sig = null;
  const last = blocks.length - 1;
  if(blocks.length > 3 && !URL_ONLY.test(blocks[last]) && blocks[last].split('\n').length >= 2 && !/:$/.test(blocks[last].split('\n')[0])) sig = blocks.pop();
  for(let i = 0; i < blocks.length; i++){
    const b = blocks[i];
    if(URL_ONLY.test(b)){
      const note = blocks[i + 1] && /^the link works/i.test(blocks[i + 1]) ? blocks[++i] : '';
      out += '<p style="margin:4px 0 16px"><a href="' + escH(b) + '" style="display:inline-block;background:#0a3fb0;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;border-radius:8px;padding:12px 22px">' + escH(button) + '</a></p>'
        + '<p style="margin:0 0 16px;font-size:12.5px;line-height:1.6;color:#6b7780">Or copy this link into your browser:<br><a href="' + escH(b) + '" style="color:#6b7780">' + escH(b) + '</a>' + (note ? '<br>' + escH(note) : '') + '</p>';
    }else out += '<p style="' + P + '">' + escH(b).replace(/\n/g, '<br>') + '</p>';
  }
  if(sig){ const L = sig.split('\n'); out += '<div style="border-top:1px solid #e6e9ec;margin-top:6px;padding-top:12px;font-size:13px;line-height:1.55;color:#1f2a33"><b>' + escH(L[0]) + '</b>' + (L.length > 1 ? '<br><span style="color:#6b7780">' + L.slice(1).map(escH).join('<br>') + '</span>' : '') + '</div>'; }
  const logo = baseUrl() + '/logo-full.png';
  return '<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f3f5f7">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f7"><tr><td align="center" style="padding:20px 12px">'
    + '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="width:100%;max-width:520px;background:#ffffff;border:1px solid #e1e6ea;border-radius:10px;font-family:Arial,Helvetica,sans-serif">'
    + '<tr><td style="padding:16px 22px;border-bottom:4px solid #ffdc4b"><img src="' + escH(logo) + '" alt="Lucas Industrial" height="40" style="display:block;height:40px;width:auto;border:0"></td></tr>'
    + '<tr><td style="padding:22px">' + out + '</td></tr></table></td></tr></table></body></html>';
}
function reachLine(user){ return 'Reach out if you run into issues.' + (user.phone ? ' ' + user.phone : ''); }
function sigBlock(user){ return user.name + '\nLucas Industrial\n' + (user.phone ? user.phone + ' · ' : '') + user.email; }
// What a link asks the sub for, in words: the same rules the sub's page uses for "Add What We Need".
function askedFor(p, purpose){
  if(purpose === 'onboard') return 'new onboard info';
  const c = p.compliance || {}, today = new Date().toISOString().slice(0, 10), out = [];
  if(!(p.contactName && p.phone && p.email && p.address)) out.push('company details');
  if(!(Array.isArray(p.skills) && p.skills.length)) out.push('skillsets');
  if(!licOf(p).length) out.push('licensed states');
  if(!(c.license && c.license.has)) out.push('business license');
  if(!(c.w9 && c.w9.has)) out.push('W-9');
  const e = c.coi && c.coi.expires, left = e ? Math.round((Date.parse(e + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null;
  if(!(c.coi && c.coi.has) || left == null || left <= 30) out.push('certificate of insurance');
  if(!out.length) return 'information';
  return out.length === 1 ? out[0] : out.slice(0, -1).join(', ') + ' and ' + out[out.length - 1];
}
// A PM dropped a file on a compliance row: read it (nothing is stored here). A W-9 that shows a Social Security number is turned away.
router.post('/read-file', W, express.raw({ type: () => true, limit: '19mb' }), wrap(async (req, res) => {
  const kind = String(req.query.kind || ''); if(!['license', 'w9', 'coi'].includes(kind)) return res.status(400).json({ error: 'bad_kind' });
  if(!hit('rd', String(req.user.id), 60, 3600000)) return res.status(429).json({ error: 'too_many_reads' });
  const name = cleanName(req.query.name), ext = extOf(name), body = req.body;
  if(!Buffer.isBuffer(body) || !body.length) return res.status(400).json({ error: 'empty_file' });
  if(!EXT[ext] || !MAGIC[ext](body)) return res.status(415).json({ error: 'pdf_or_photo_only' });
  const read = await readDoc(kind, body, ext);
  if(kind === 'w9' && read && read.ssn){
    if(req.query.personId) await event(req.query.personId, 'rejected', 'A W-9 for this sub was turned away because it showed a Social Security number (not stored). Ask for one with an EIN.', { userId: req.user.id, userName: req.user.name });
    return res.status(422).json({ error: 'w9_has_ssn' });
  }
  res.json({ ok: true, read: read || null });
}));
router.post('/create', W, express.json({ limit: '5kb' }), wrap(async (req, res) => {
  const b = req.body || {}, purpose = b.purpose === 'compliance' ? 'compliance' : 'onboard';
  const board = (await handoff.readBoard()).board, p = personOf(board, b.personId);
  if(!p || p.type !== 'sub') return res.status(404).json({ error: 'sub_not_found' });
  if(!hit('mk', String(req.user.id), 60, 3600000)) return res.status(429).json({ error: 'too_many_links' });
  const token = await newCode(), now = Date.now();
  const [r] = await pool.query('INSERT INTO sub_links (token_hash, person_id, purpose, created_at, expires_at, created_by, created_by_name, created_by_email, asked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [sha256(token), String(p.id), purpose, now, now + TTL_MS, req.user.id, req.user.name, req.user.email, askedFor(p, purpose)]);
  const url = baseUrl() + '/profile/' + token;
  await event(p.id, 'link', req.user.name + (purpose === 'onboard' ? ' made a profile link for ' : ' made a compliance-update link for ') + p.name, { userId: req.user.id, userName: req.user.name, linkId: Number(r.insertId) });
  await audit(req.user, 'sublink.create', 'person', String(p.id), { purpose }, req.ip);
  const first = String(p.contactName || '').trim().split(/\s+/)[0] || String(p.name || '').trim() || 'there';   // greeting: the contact's first name if we have it, otherwise the company name
  const exp = (p.compliance && p.compliance.coi && p.compliance.coi.expires) || '';
  const asked = askedFor(p, purpose), insurance = purpose !== 'onboard' && asked === 'certificate of insurance';
  const subject = purpose === 'onboard' ? 'Complete Your Profile With Lucas Industrial' : insurance ? 'Updated insurance certificate needed' : 'Updates needed for your Lucas Industrial profile';
  const lead = purpose === 'onboard'
    ? 'To get you set up with Lucas Industrial, please complete your company profile and upload your business license, W-9 and certificate of insurance. It takes about 5 minutes and needs no login:'
    : insurance
      ? (exp ? 'The certificate of insurance we have on file for ' + p.name + ' expires on ' + exp + '. ' : 'We need an updated certificate of insurance for ' + p.name + '. ') + 'Please upload the new one here (no login needed):'
      : 'We need a few updates to the information we have on file for ' + p.name + '. Please update your profile or upload new documents here (no login needed):';
  const text = 'Hi ' + first + ',\n\n' + lead + '\n\n' + url + '\n\nThe link works for 30 days.\n\n' + reachLine(req.user) + '\n\n' + sigBlock(req.user);
  res.json({ ok: true, id: Number(r.insertId), url, expiresAt: now + TTL_MS, email: { to: p.email || '', subject, text } });
}));
// The PM sent it (by hand until sending is switched on): record that.
// ---- Sending through the company's Google Workspace (as the PM who clicks send; the company inbox and the PM are copied) ----
const sendLog = new Map();   // user id -> send times, for a simple hourly cap
router.get('/mail-status', W, wrap(async (req, res) => {
  const ok = gmail.enabled() && gmail.allowedSender(req.user.email);
  res.json({ enabled: ok, from: ok ? req.user.email : '', copiesGo: !!gmail.goInbox() });
}));
router.post('/:id/send', W, express.json({ limit: '30kb' }), wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM sub_links WHERE id = ?', [Number(req.params.id) || 0]); const l = rows[0]; if(!l) return res.status(404).json({ error: 'not_found' });
  if(Number(l.created_by) !== Number(req.user.id)) return res.status(403).json({ error: 'forbidden' });
  if(Number(l.expires_at) < Date.now()) return res.status(410).json({ error: 'expired' });
  if(!gmail.enabled()) return res.status(503).json({ error: 'not_configured' });
  const b = req.body || {}, subject = String(b.subject || '').slice(0, 200).trim(), text = String(b.text || '').slice(0, 6000);
  if(!subject || !text.trim()) return res.status(400).json({ error: 'bad_request' });
  const hits = (sendLog.get(req.user.id) || []).filter(t => t > Date.now() - 3600000); if(hits.length >= 20) return res.status(429).json({ error: 'too_many' });
  const p = personOf((await handoff.readBoard()).board, l.person_id); if(!p) return res.status(404).json({ error: 'not_found' });
  // The only place this goes is the email on the sub's own record.
  try{ var r = await gmail.sendAs({ from: req.user.email, fromName: req.user.name, to: p.email, subject, text, html: renderEmailHtml(text, BUTTON_LABEL(l.asked)) }); }
  catch(e){ if(!(e instanceof gmail.MailError)) throw e; const st = { not_approved: 502, bad_sender: 400, bad_recipient: 400, token_failed: 502, send_failed: 502, not_configured: 503 }[e.code] || 502; return res.status(st).json({ error: e.code, message: e.message }); }
  sendLog.set(req.user.id, hits.concat(Date.now()));
  await pool.query('UPDATE sub_links SET sent_at = ? WHERE id = ?', [Date.now(), l.id]);
  await event(l.person_id, 'sent', req.user.name + ' emailed ' + (l.purpose === 'onboard' ? 'a profile link' : 'a request for updated documents') + ' to ' + p.email + (r.bcc.length ? ' (copied to ' + r.bcc.join(' and ') + ')' : ''), { userId: req.user.id, userName: req.user.name, linkId: l.id });
  res.json({ ok: true, to: p.email, bcc: r.bcc });
}));
router.post('/:id/sent', W, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT * FROM sub_links WHERE id = ?', [Number(req.params.id) || 0]); const l = rows[0]; if(!l) return res.status(404).json({ error: 'not_found' });
  if(Number(l.created_by) !== Number(req.user.id)) return res.status(403).json({ error: 'forbidden' });
  await pool.query('UPDATE sub_links SET sent_at = ? WHERE id = ?', [Date.now(), l.id]);
  const board = (await handoff.readBoard()).board, p = personOf(board, l.person_id);
  await event(l.person_id, 'sent', req.user.name + (l.purpose === 'onboard' ? ' sent a profile link' : ' requested updated compliance documents') + (p && p.email ? ' to ' + p.email : ''), { userId: req.user.id, userName: req.user.name, linkId: l.id });
  res.json({ ok: true });
}));
router.post('/event', W, express.json({ limit: '5kb' }), wrap(async (req, res) => {
  const b = req.body || {}, kinds = { created: 'created by', edited: 'details changed by' };
  if(!kinds[b.kind] || !b.personId) return res.status(400).json({ error: 'bad_request' });
  await event(b.personId, b.kind, (b.text ? String(b.text).slice(0, 380) : 'Sub ' + kinds[b.kind] + ' ' + req.user.name), { userId: req.user.id, userName: req.user.name }); res.json({ ok: true });
}));
router.get('/events', R, wrap(async (req, res) => {
  const [rows] = await pool.query('SELECT id, at, kind, text, user_name, file_id FROM person_events WHERE person_id = ? ORDER BY at DESC, id DESC LIMIT 300', [String(req.query.personId || '')]);
  // The newest request that was sent and has not been answered yet (and has not expired): shown to the PM as a reminder.
  const [pl] = await pool.query('SELECT id, sent_at, created_by_name, asked, expires_at FROM sub_links WHERE person_id = ? AND sent_at IS NOT NULL AND completed_at IS NULL AND expires_at > ? ORDER BY sent_at DESC LIMIT 1', [String(req.query.personId || ''), Date.now()]);
  const pending = pl[0] ? { linkId: Number(pl[0].id), at: Number(pl[0].sent_at), by: pl[0].created_by_name || 'A PM', data: pl[0].asked || 'information', expiresAt: Number(pl[0].expires_at) } : null;
  res.json({ pending, events: rows.map(r => ({ id: Number(r.id), at: Number(r.at), kind: r.kind, text: r.text, by: r.user_name || '', fileId: r.file_id ? Number(r.file_id) : null })) });
}));
router._renderEmailHtml = renderEmailHtml; router._buttonLabel = BUTTON_LABEL;   // exposed for tests only
module.exports = router;
