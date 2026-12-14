// Google Drive import (Builder only). Reads the company's project folders with read-only access, matches each folder to the older bids by
// the estimate numbers in its file names (or the store number in the folder name), and copies every file into those bids' Media & Documents.
// Nothing in Drive is changed. Nothing here is ever deleted. A file already copied is never copied twice.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const EXPORT = { 'application/vnd.google-apps.document': ['application/pdf', '.pdf'], 'application/vnd.google-apps.spreadsheet': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'], 'application/vnd.google-apps.presentation': ['application/pdf', '.pdf'], 'application/vnd.google-apps.drawing': ['application/pdf', '.pdf'] };
const EST_RE = /(?:estimate|invoice)[\s_#\-]*(\d{3,5})/i;

const idFromLink = s => { s = String(s || '').trim(); const m = s.match(/\/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/); return m ? m[1] : (/^[\w-]{10,}$/.test(s) ? s : ''); };
const normStore = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, '');
// "Walmart #4333-1009 Fairhope, AL. - Rick Shipman Construction" -> { store: '43331009', state: 'AL' }; "Costco #339 - Greensboro, NC - Span" -> { store: '339', state: 'NC' }
function parseFolderName(name){
  const n = String(name || '').replace(/\*\*\*.*$/, '');
  let m = n.match(/#\s*([\d][\w\-.]*)/) || n.match(/\b(\d{3,5}\s*[-.]\s*\d{3,4})\b/) || n.match(/\b(?:WM|WMNM|WNM|Walmart|Sam'?s(?: Club)?|Costco|Target|Tractor Supply|Aldi|Food Lion)\s+(\d[\w\-.]*)/i);
  const st = n.match(/,\s*([A-Z]{2})\b\.?/);
  return { store: m ? normStore(m[1].replace(/\./g, '-')) : '', state: st ? st[1] : '' };
}
const kindFor = (name, mime) => {
  const n = String(name || '').toLowerCase();
  if(/^(?:rev\s*\d+\s*-\s*)?(?:.*)(?:estimate|bid submission)/.test(n) && /\.pdf$/.test(n)) return 'Bid documents';
  if(/drawing|plan set|plans?\b|\bset\b|\bdwg\b|\.dwg$|\.dxf$|sheet|elevation|detail/.test(n)) return 'Drawings';
  if(/contract|signed|docusign|\bco\b|change order|agreement/.test(n)) return 'Contracts';
  if(/^image\//.test(mime || '') || /\.(jpe?g|png|heic|gif|webp)$/.test(n)) return 'Photos';
  if(/report|inspection/.test(n)) return 'Reports';
  return 'Other';
};
const extOf = n => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(n || ''); return m ? m[1].toLowerCase() : ''; };
const cleanName = n => String(n || 'file').replace(/[\\/\0]/g, '_').replace(/[^\w.\- ()&,#+]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 180) || 'file';

function make({ pool, getSetting, setSetting, dir, fetchImpl, now, audit: auditFn }){
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const clock = now || (() => Date.now());
  let tokenCache = { at: '', exp: 0 };
  const cfg = () => ({ id: process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '', secret: process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || '' });
  const configured = () => !!(cfg().id && cfg().secret);
  const statePath = path.join(dir, 'gdrive-scan.json');

  async function accessToken(){
    if(tokenCache.at && tokenCache.exp > clock() + 60000) return tokenCache.at;
    const rt = await getSetting('gdrive_refresh_token', '');
    if(!rt) throw Object.assign(new Error('not_connected'), { code: 'not_connected' });
    const body = new URLSearchParams({ client_id: cfg().id, client_secret: cfg().secret, refresh_token: rt, grant_type: 'refresh_token' });
    const r = await doFetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const j = await r.json().catch(() => ({}));
    if(!r.ok || !j.access_token) throw Object.assign(new Error('token_failed'), { code: 'token_failed', detail: j.error || r.status });
    tokenCache = { at: j.access_token, exp: clock() + (Number(j.expires_in) || 3000) * 1000 };
    return j.access_token;
  }
  async function gapi(url, opt){
    for(let a = 0; a < 4; a++){
      const r = await doFetch(url, Object.assign({ headers: { Authorization: 'Bearer ' + await accessToken() } }, opt || {}));
      if(r.status === 401){ tokenCache = { at: '', exp: 0 }; continue; }
      if(r.status === 429 || r.status >= 500){ await new Promise(s => setTimeout(s, 800 * (a + 1))); continue; }
      return r;
    }
    throw new Error('drive_unavailable');
  }
  const listChildren = async (folderId, onPage) => {
    let tok = '';
    do{
      const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
      const r = await gapi(`${API}/files?q=${q}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=${encodeURIComponent('nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,md5Checksum,shortcutDetails)')}${tok ? '&pageToken=' + encodeURIComponent(tok) : ''}`);
      const j = await r.json().catch(() => ({}));
      if(!r.ok) throw new Error('list_failed:' + (j.error && j.error.message || r.status));
      await onPage(j.files || []); tok = j.nextPageToken || '';
    }while(tok);
  };

  // ---- Scan: walk every folder under the chosen roots (never changes anything), match to bids, count files and bytes.
  const job = { scan: { phase: 'idle' }, imp: { phase: 'idle' } };
  async function scan(roots){
    const s = job.scan = { phase: 'scanning', folders: 0, files: 0, bytes: 0, startedAt: clock(), error: '' };
    try{
      const [bids] = await pool.query('SELECT id, legacy_number, store_number, state, city FROM est_bids WHERE legacy_number IS NOT NULL AND deleted_at IS NULL');
      const byLegacy = new Map(bids.map(b => [String(b.legacy_number), b]));
      const byStore = new Map(); bids.forEach(b => { const k = normStore(b.store_number); if(!k) return; (byStore.get(k) || byStore.set(k, []).get(k)).push(b); });
      const folders = [];      // { id, name, path, parent, files: [] }
      const queue = roots.map(r => ({ id: r.id, name: r.name || 'root', path: r.name || 'root', parent: null }));
      while(queue.length){
        const f = queue.shift(); f.files = []; folders.push(f); s.folders++;
        await listChildren(f.id, async items => {
          for(const it of items){
            if(it.mimeType === FOLDER) queue.push({ id: it.id, name: it.name, path: f.path + ' / ' + it.name, parent: f });
            else if(it.mimeType === 'application/vnd.google-apps.shortcut') continue;
            else{ f.files.push({ id: it.id, name: it.name, mime: it.mimeType, size: Number(it.size) || 0, md5: it.md5Checksum || '' }); s.files++; s.bytes += Number(it.size) || 0; }
          }
        });
      }
      // each folder gets the bids named by estimate numbers in its own file names; folders without any inherit from their parent, then fall back to the store number in the folder name
      const own = f => { const set = new Set(); f.files.forEach(x => { const m = EST_RE.exec(x.name); if(m && byLegacy.has(m[1])) set.add(m[1]); }); return set; };
      const resolve = f => {
        if(f.bids) return f.bids;
        const o = own(f);
        if(o.size){ f.how = 'estimate numbers'; return f.bids = [...o]; }
        const pn = parseFolderName(f.name);
        if(pn.store){ const c = (byStore.get(pn.store) || []).filter(b => !pn.state || !b.state || b.state === pn.state); if(c.length){ f.how = 'store number in folder name'; return f.bids = c.map(b => String(b.legacy_number)); } }
        if(f.parent){ const p = resolve(f.parent); if(p.length){ f.how = f.parent.how ? f.parent.how + ' (parent folder)' : 'parent folder'; return f.bids = p; } }
        return f.bids = [];
      };
      const items = [], unmatched = [], perFolder = [];
      let matchedFiles = 0, matchedBytes = 0, unmatchedFiles = 0;
      for(const f of folders){
        const b = resolve(f);
        if(!f.files.length) continue;
        const bytes = f.files.reduce((a, x) => a + x.size, 0);
        if(b.length){ perFolder.push({ path: f.path, files: f.files.length, mb: Math.round(bytes / 1048576), bids: b.length, how: f.how }); f.files.forEach(x => items.push({ id: x.id, name: x.name, mime: x.mime, size: x.size, md5: x.md5, folder: f.path, bids: b })); matchedFiles += f.files.length; matchedBytes += bytes; }
        else{ unmatched.push({ path: f.path, files: f.files.length, mb: Math.round(bytes / 1048576) }); unmatchedFiles += f.files.length; }
      }
      const out = { at: clock(), roots, folders: folders.length, files: s.files, bytes: s.bytes, matchedFiles, matchedBytes, unmatchedFiles, unmatched, perFolder, items };
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(statePath, JSON.stringify(out));
      Object.assign(s, { phase: 'done', matchedFiles, matchedBytes, unmatchedFiles, finishedAt: clock() });
      return out;
    }catch(e){ console.error('[gdrive] scan', e); s.phase = 'error'; s.error = e.code || e.message || 'failed'; throw e; }
  }
  const summary = out => out ? { at: out.at, folders: out.folders, files: out.files, mb: Math.round(out.bytes / 1048576), matchedFiles: out.matchedFiles, matchedMb: Math.round(out.matchedBytes / 1048576), unmatchedFiles: out.unmatchedFiles, unmatched: out.unmatched.slice(0, 300), perFolder: out.perFolder.slice(0, 600) } : null;
  const loadScan = async () => { try{ return JSON.parse(await fs.promises.readFile(statePath, 'utf8')); }catch(e){ return null; } };

  // ---- Import: copy each matched file to the server's disk once, and give every matching bid its own Media & Documents row for it.
  async function ensureTable(){
    await pool.query('CREATE TABLE IF NOT EXISTS gdrive_files (drive_id VARCHAR(80) PRIMARY KEY, stored_name VARCHAR(160) NOT NULL, sha256 VARCHAR(64) NOT NULL, size BIGINT NOT NULL, name VARCHAR(255) NOT NULL, mime VARCHAR(120) NOT NULL, copied_at BIGINT NOT NULL)');
  }
  async function downloadTo(item){
    const exp = EXPORT[item.mime];
    const url = exp ? `${API}/files/${item.id}/export?mimeType=${encodeURIComponent(exp[0])}` : `${API}/files/${item.id}?alt=media&supportsAllDrives=true`;
    const r = await gapi(url);
    if(!r.ok || !r.body) throw new Error('download_failed:' + r.status);
    const ext = exp ? exp[1].slice(1) : (extOf(item.name) || 'bin');
    const stored = clock().toString(36) + '-' + crypto.randomBytes(8).toString('hex') + '.' + ext.replace(/[^a-z0-9]/g, '').slice(0, 8);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, stored + '.part'), h = crypto.createHash('sha256');
    let size = 0;
    const src = Readable.fromWeb(r.body); src.on('data', c => { h.update(c); size += c.length; });
    await pipeline(src, fs.createWriteStream(tmp, { flags: 'wx' }));
    await fs.promises.rename(tmp, path.join(dir, stored));
    return { stored, sha: h.digest('hex'), size, ext, name: exp && !extOf(item.name) ? item.name + exp[1] : (exp ? item.name.replace(/\.[^.]+$/, '') + exp[1] : item.name) };
  }
  const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword', csv: 'text/csv', txt: 'text/plain', zip: 'application/zip', dwg: 'application/octet-stream', mp4: 'video/mp4', mov: 'video/quicktime' };
  async function runImport(user, opts){
    const o = opts || {};
    const sc = await loadScan(); if(!sc) throw new Error('scan_first');
    await ensureTable();
    const [bids] = await pool.query('SELECT id, legacy_number FROM est_bids WHERE legacy_number IS NOT NULL AND deleted_at IS NULL');
    const idOf = new Map(bids.map(b => [String(b.legacy_number), String(b.id)]));
    let items = sc.items; if(o.skipPhotos) items = items.filter(i => !/^image\//.test(i.mime)); if(o.maxMb) items = items.filter(i => i.size <= o.maxMb * 1048576);
    const s = job.imp = { phase: 'running', total: items.length, done: 0, copied: 0, linked: 0, skipped: 0, bytes: 0, failed: [], startedAt: clock() };
    const audit = auditFn || require('./audit').audit;
    let idx = 0;
    const worker = async () => {
      while(idx < items.length){
        const it = items[idx++];
        try{
          const [have] = await pool.query('SELECT * FROM gdrive_files WHERE drive_id = ?', [it.id]);
          let rec = have[0];
          if(!rec){
            const d = await downloadTo(it);
            await pool.query('INSERT INTO gdrive_files (drive_id, stored_name, sha256, size, name, mime, copied_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [it.id, d.stored, d.sha, d.size, cleanName(d.name), MIME[d.ext] || 'application/octet-stream', clock()]);
            rec = { stored_name: d.stored, sha256: d.sha, size: d.size, name: cleanName(d.name), mime: MIME[d.ext] || 'application/octet-stream' };
            s.copied++; s.bytes += d.size;
          }else s.skipped++;
          const kind = kindFor(rec.name, it.mime);
          for(const lg of it.bids){
            const bid = idOf.get(String(lg)); if(!bid) continue;
            const [dup] = await pool.query("SELECT id FROM media_files WHERE entity_type = 'bid' AND entity_id = ? AND sha256 = ? LIMIT 1", [bid, rec.sha256]);
            if(dup.length) continue;
            await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
              ['bid', bid, rec.name, rec.stored_name, rec.mime, Number(rec.size), rec.sha256, kind, 'From Google Drive: ' + it.folder, user.id, user.name, user.username || null, clock()]);
            s.linked++;
          }
        }catch(e){ s.failed.push({ name: it.name, folder: it.folder, error: String(e.message || e).slice(0, 120) }); }
        s.done++;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    s.phase = 'done'; s.finishedAt = clock();
    try{ await audit(user, 'import.gdrive', 'bid', 0, { files: s.total, copied: s.copied, linked: s.linked, failed: s.failed.length }); }catch(e){}
    return s;
  }
  return { configured, cfg, scan, summary, loadScan, runImport, job, accessToken, gapi, statePath };
}
module.exports = { make, idFromLink, parseFolderName, kindFor, normStore, EST_RE, cleanName };
