// Builder-only Google Drive import. Mounted at /api/estimator/drive BEFORE the estimator router.
// Read-only Google access. Connect once, scan (nothing copied), then import into each older bid's Media & Documents.
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const pool = require('../config/db');
const { requireAuth, blockUntilPasswordChanged } = require('../lib/auth');
const { audit } = require('../lib/audit');
const { getSetting, setSetting } = require('../lib/schema');
const gd = require('../lib/gdrive');

const DIR = process.env.FILES_DIR || path.join(__dirname, '..', 'data', 'files');
const drive = gd.make({ pool, getSetting, setSetting, dir: DIR, audit });
const APP_URL = () => process.env.APP_URL || 'https://go.lucasindustrial.us';
// PUBLIC_BACKEND_URL ends in /pm for the Project Manager; the estimator's routes are not under /pm.
const API_URL = req => String(process.env.API_URL || process.env.PUBLIC_BACKEND_URL || ((req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host'))).replace(/\/+$/, '').replace(/\/pm$/, '');
const redirectUri = req => API_URL(req) + '/api/estimator/drive/callback';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const sign = s => crypto.createHmac('sha256', drive.cfg().secret || 'x').update(s).digest('hex').slice(0, 32);
const isBuilder = u => u && u.role_key === 'builder';
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { console.error('[drive]', e); res.status(500).json({ error: e.code || e.message || 'server_error' }); });

const pub = express.Router();
// Google sends the browser back here; no login token travels with it, so the signed state proves who started it.
pub.get('/callback', wrap(async (req, res) => {
  const back = APP_URL() + '/estimator?drive=';
  try{
    const [uid, ts, sig] = String(req.query.state || '').split('.');
    if(!drive.configured() || !uid || sig !== sign(uid + '.' + ts) || Date.now() - Number(ts) > 15 * 60000) return res.redirect(back + 'bad_state');
    if(req.query.error || !req.query.code) return res.redirect(back + 'denied');
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: String(req.query.code), client_id: drive.cfg().id, client_secret: drive.cfg().secret, redirect_uri: redirectUri(req), grant_type: 'authorization_code' }) });
    const j = await r.json().catch(() => ({}));
    if(!r.ok || !j.refresh_token) return res.redirect(back + (j.error ? 'failed' : 'no_refresh'));
    await setSetting('gdrive_refresh_token', j.refresh_token);
    let who = '';
    try{ const a = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', { headers: { Authorization: 'Bearer ' + j.access_token } }); who = ((await a.json()).user || {}).emailAddress || ''; }catch(e){}
    await setSetting('gdrive_account', who);
    await audit({ id: Number(uid) }, 'drive.connect', 'settings', 'gdrive', { account: who }, req.ip);
    res.redirect(back + 'connected');
  }catch(e){ console.error('[drive] callback', e); res.redirect(back + 'failed'); }
}));

const router = express.Router();
router.use('/', pub);
router.use(requireAuth, blockUntilPasswordChanged, (req, res, next) => isBuilder(req.user) ? next() : res.status(403).json({ error: 'forbidden' }));

router.get('/status', wrap(async (req, res) => {
  const sc = await drive.loadScan();
  res.json({ configured: drive.configured(), connected: !!(await getSetting('gdrive_refresh_token', '')), account: await getSetting('gdrive_account', ''), redirectUri: redirectUri(req),
    scan: drive.job.scan, import: drive.job.imp, last: drive.summary(sc), folders: await getSetting('gdrive_roots', '') });
}));
router.post('/connect', wrap(async (req, res) => {
  if(!drive.configured()) return res.status(400).json({ error: 'not_configured' });
  const st = req.user.id + '.' + Date.now();
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: drive.cfg().id, redirect_uri: redirectUri(req), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state: st + '.' + sign(st) });
  res.json({ url });
}));
router.post('/disconnect', wrap(async (req, res) => { await setSetting('gdrive_refresh_token', ''); await setSetting('gdrive_account', ''); await audit(req.user, 'drive.disconnect', 'settings', 'gdrive', null, req.ip); res.json({ ok: true }); }));
// Folders to scan: pasted Drive links or ids, one per line. Reading only.
router.post('/scan', wrap(async (req, res) => {
  if(drive.job.scan.phase === 'scanning') return res.status(409).json({ error: 'already_running' });
  const lines = String((req.body || {}).folders || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const roots = lines.map(l => ({ id: gd.idFromLink(l), name: '' })).filter(r => r.id);
  if(!roots.length) return res.status(400).json({ error: 'no_folders' });
  await setSetting('gdrive_roots', lines.join('\n'));
  for(const r of roots){ const m = await drive.gapi('https://www.googleapis.com/drive/v3/files/' + r.id + '?supportsAllDrives=true&fields=name,mimeType'); const j = await m.json().catch(() => ({})); if(!m.ok) return res.status(400).json({ error: 'cannot_open_folder', id: r.id }); r.name = j.name || r.id; }
  drive.scan(roots).catch(() => {});      // runs in the background; /status shows progress
  res.json({ started: true });
}));
router.post('/import', wrap(async (req, res) => {
  if(drive.job.imp.phase === 'running') return res.status(409).json({ error: 'already_running' });
  if(!(await drive.loadScan())) return res.status(400).json({ error: 'scan_first' });
  const b = req.body || {};
  drive.runImport(req.user, { skipPhotos: !!b.skipPhotos, maxMb: Number(b.maxMb) || 0 }).catch(e => { drive.job.imp.phase = 'error'; drive.job.imp.error = e.message; });
  res.json({ started: true });
}));
// Tidy-up of what the import filed. Preview first (apply:false), then apply. Hides, never deletes.
const COMPANY_WIDE = /safety manual|fall protection program|silica control plan|\bW-?9\b|blank change request|labor rate workbook - (?:blank|template)/i;
router.post('/tidy', wrap(async (req, res) => {
  const apply = !!(req.body && req.body.apply);
  const [rows] = await pool.query("SELECT m.id, m.name, m.kind, m.caption, m.sha256, m.hidden, COALESCE(NULLIF(LOWER(b.store_number), ''), CONCAT(LOWER(b.city), b.state)) AS skey FROM media_files m LEFT JOIN est_bids b ON b.id = m.entity_id WHERE m.entity_type = 'bid' AND m.caption LIKE 'From Google Drive:%'");
  const spread = new Map(); rows.forEach(r => { (spread.get(r.sha256) || spread.set(r.sha256, new Set()).get(r.sha256)).add(r.skey); });
  const cw = rows.filter(r => !r.hidden && (COMPANY_WIDE.test(r.name) || spread.get(r.sha256).size >= 4));
  const pa = rows.filter(r => r.kind === 'Other' && /pay\s*app/i.test(r.name + ' ' + String(r.caption || '')));
  const names = new Map(); cw.forEach(r => names.set(r.name, (names.get(r.name) || 0) + 1));
  const out = { applied: apply, companyWide: cw.length, companyWideFiles: [...names].sort((a, b) => b[1] - a[1]).slice(0, 25).map(x => x[0] + ' (' + x[1] + ')'), payApps: pa.length };
  if(apply){
    for(let i = 0; i < cw.length; i += 500) await pool.query('UPDATE media_files SET hidden = 1, hidden_by_name = ?, hidden_at = ?, hidden_reason = ? WHERE id IN (?)', [req.user.name, Date.now(), 'Company-wide document, not specific to this project', cw.slice(i, i + 500).map(r => r.id)]);
    for(let i = 0; i < pa.length; i += 500) await pool.query("UPDATE media_files SET kind = 'Pay applications' WHERE id IN (?)", [pa.slice(i, i + 500).map(r => r.id)]);
    await audit(req.user, 'drive.tidy', 'media', 'gdrive', { hidden: cw.length, payApps: pa.length }, req.ip);
  }
  res.json(out);
}));
router.get('/qc', wrap(async (req, res) => { res.json(await drive.qc()); }));
router.get('/manifest.csv', wrap(async (req, res) => { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="drive-import-manifest.csv"' }); res.send(await drive.manifestCsv()); }));
module.exports = router;
