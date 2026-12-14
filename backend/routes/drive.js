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
router.get('/qc', wrap(async (req, res) => { res.json(await drive.qc()); }));
router.get('/manifest.csv', wrap(async (req, res) => { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="drive-import-manifest.csv"' }); res.send(await drive.manifestCsv()); }));
module.exports = router;
