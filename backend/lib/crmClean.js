// CRM clean-up from the bids (Builder only). Reads every bid's customer and the "Prepared For" block on its estimate, and proposes:
//   - NEW contacts that appear on bids but not in the CRM
//   - for contacts already in the CRM: blank fields filled (never overwriting what is typed), other spellings added to "also called", phone / state / zip tidied
//   - differences it will NOT change (the CRM says one thing, the bids another) are listed for a person to decide
// Preview first; every run is kept so it can be undone (new contacts are turned off, edited ones are put back). Nothing is deleted.
const gcLib = require('./gcs');
const { normState } = require('./states');
const FIELDS = ['contact', 'phone', 'email', 'address', 'city', 'state', 'zip'];
let ready = false;
async function ensure(pool){
  if(ready) return;
  await pool.query('CREATE TABLE IF NOT EXISTS est_crm_runs (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, at BIGINT NOT NULL, by_name VARCHAR(120) NULL, summary TEXT NULL, changes MEDIUMTEXT NOT NULL, undone_at BIGINT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  ready = true;
}
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const stripParen = s => clean(String(s || '').replace(/\s*\([^)]*\)\s*$/, ''));
function phone(v){
  const t = clean(v); if(!t) return t; const m = /^\+?1?[\s.\-]*\(?(\d{3})\)?[\s.\-]*(\d{3})[\s.\-]*(\d{4})(.*)$/.exec(t); if(!m) return t;
  const ext = clean(m[4].replace(/^[\s,;:-]+/, '')); return '(' + m[1] + ') ' + m[2] + '-' + m[3] + (ext ? ' ' + (/^(ext|x)/i.test(ext) ? ext.replace(/^x\s*/i, 'ext. ') : ext) : '');
}
const state = v => { const t = clean(v); return t ? (normState(t) || t) : t; };
const zip = v => { const t = clean(v); const m = /^(\d{5})(?:[\s-]?(\d{4}))?$/.exec(t); return m ? m[1] + (m[2] ? '-' + m[2] : '') : t; };
const tidy = (k, v) => k === 'phone' ? phone(v) : k === 'state' ? state(v) : k === 'zip' ? zip(v) : k === 'email' ? clean(v).toLowerCase() : clean(v);
const mode = arr => { const c = new Map(); arr.filter(Boolean).forEach(v => c.set(v, (c.get(v) || 0) + 1)); let best = '', n = 0; for(const [v, k] of c) if(k > n){ best = v; n = k; } return best; };

async function scan(pool){
  await ensure(pool);
  const gcs = await gcLib.list(false), act = gcs.filter(g => g.active);
  const [bids] = await pool.query('SELECT b.id, b.customer, e.doc FROM est_bids b LEFT JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL OR b.merged_into IS NOT NULL');
  const groups = new Map();   // key: 'gc:<id>' | 'new:<norm>'
  for(const b of bids){
    const cust = clean(b.customer); let doc = null; try{ doc = b.doc ? JSON.parse(b.doc) : null; }catch(e){}
    const pfName = stripParen(doc && doc.preparedFor && doc.preparedFor.name);
    const label = cust || pfName; if(!label || gcLib.junkName(label)) continue;
    const g = gcLib.match(act, label), key = g ? 'gc:' + g.id : 'new:' + (gcLib.norm(label) || label.toLowerCase());
    const e = groups.get(key) || { key, gc: g || null, names: [], count: 0, f: {} }; e.count++; e.names.push(label); if(pfName && gcLib.norm(pfName) !== gcLib.norm(label)) e.names.push(pfName);
    const f = doc ? gcLib.fromEstimate(doc) : null; if(f) for(const k of FIELDS) if(f[k]) (e.f[k] = e.f[k] || []).push(tidy(k, f[k]));
    groups.set(key, e);
  }
  const out = { updates: [], adds: [], tidies: [], conflicts: [], bidsSeen: bids.length };
  const touched = new Set();
  for(const e of groups.values()){
    const vote = {}; for(const k of FIELDS) vote[k] = mode(e.f[k] || []);
    if(e.gc){
      const g = e.gc; touched.add(g.id); const set = {}, why = [];
      for(const k of FIELDS){ const cur = clean(g[k]), tc = tidy(k, g[k]);
        if(!cur && vote[k]){ set[k] = vote[k]; why.push('adds ' + k); }
        else if(cur && tc !== cur){ set[k] = tc; why.push('tidies ' + k); }
        else if(cur && vote[k] && gcLib.norm(vote[k]) !== gcLib.norm(cur) && k !== 'contact') out.conflicts.push({ gcId: g.id, name: g.name, field: k, crm: cur, bids: vote[k], bidsCount: (e.f[k] || []).length }); }
      const have = new Set([gcLib.norm(g.name)].concat(String(g.aka || '').split(/[\n;,]+/).map(gcLib.norm)).filter(Boolean));
      const add = [...new Set(e.names.filter(n => !have.has(gcLib.norm(n))))].slice(0, 6);
      if(add.length){ set.aka = (g.aka ? g.aka.replace(/\s*[\n;]+\s*$/, '') + '\n' : '') + add.join('\n'); why.push('also called: ' + add.join(', ')); }
      if(Object.keys(set).length) out.updates.push({ key: e.key, gcId: g.id, name: g.name, bids: e.count, set, why });
    } else {
      const name = mode(e.names) || e.names[0], others = [...new Set(e.names.filter(n => n !== name))].slice(0, 6);
      out.adds.push({ key: e.key, name, bids: e.count, aka: others.join('\n'), fields: Object.fromEntries(FIELDS.filter(k => vote[k]).map(k => [k, vote[k]])), kind: 'gc' });
    }
  }
  // contacts no bid mentions: still tidy their phone / state / zip
  for(const g of act){ if(touched.has(g.id)) continue; const set = {}, why = []; for(const k of ['phone', 'state', 'zip', 'email']){ const cur = clean(g[k]); if(cur && tidy(k, cur) !== cur){ set[k] = tidy(k, cur); why.push('tidies ' + k); } }
    if(Object.keys(set).length) out.tidies.push({ key: 'gc:' + g.id, gcId: g.id, name: g.name, bids: 0, set, why }); }
  out.updates.sort((a, b) => b.bids - a.bids); out.adds.sort((a, b) => b.bids - a.bids);
  return out;
}

async function apply(pool, user, keys){
  await ensure(pool); const want = new Set(keys || []), sc = await scan(pool), changes = []; let upd = 0, add = 0; const now = Date.now();
  for(const u of sc.updates.concat(sc.tidies)){
    if(!want.has(u.key)) continue; const [cur] = await pool.query('SELECT * FROM est_gcs WHERE id = ?', [u.gcId]); if(!cur.length) continue;
    const before = {}, cols = Object.keys(u.set); cols.forEach(k => { before[k] = cur[0][k] == null ? null : cur[0][k]; });
    await pool.query('UPDATE est_gcs SET ' + cols.map(k => k + ' = ?').join(', ') + ', updated_at = ?, updated_by = ? WHERE id = ?', cols.map(k => u.set[k]).concat([now, user.name || '', u.gcId]));
    await pool.query('INSERT INTO est_gc_history (gc_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [u.gcId, now, user.id || null, user.name || '', user.username || null, 'update', JSON.stringify(Object.fromEntries(cols.map(k => [k, { from: before[k], to: u.set[k] }])))]);
    changes.push({ action: 'update', gcId: u.gcId, before }); upd++;
  }
  for(const a of sc.adds){
    if(!want.has(a.key)) continue; const f = a.fields || {};
    const [r] = await pool.query('INSERT INTO est_gcs (name, aka, contact, phone, email, address, city, state, zip, notes, kind, active, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
      [a.name.slice(0, 200), a.aka || '', f.contact || '', f.phone || '', f.email || '', f.address || '', f.city || '', f.state || '', f.zip || '', 'Added from the bids (CRM clean-up).', 'gc', now, now, user.name || '']);
    await pool.query('INSERT INTO est_gc_history (gc_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [r.insertId, now, user.id || null, user.name || '', user.username || null, 'create', JSON.stringify({ name: a.name, from: 'bids' })]);
    changes.push({ action: 'create', gcId: Number(r.insertId) }); add++;
  }
  if(!changes.length) return { ok: true, updated: 0, added: 0 };
  const [run] = await pool.query('INSERT INTO est_crm_runs (at, by_name, summary, changes) VALUES (?, ?, ?, ?)', [now, user.name || '', upd + ' updated, ' + add + ' added', JSON.stringify(changes)]);
  return { ok: true, updated: upd, added: add, runId: Number(run.insertId) };
}
async function runs(pool){ await ensure(pool); const [r] = await pool.query('SELECT id, at, by_name, summary, undone_at FROM est_crm_runs ORDER BY id DESC LIMIT 10'); return r.map(x => ({ id: Number(x.id), at: Number(x.at), by: x.by_name, summary: x.summary, undone: !!x.undone_at })); }
async function undo(pool, user, id){
  await ensure(pool); const [r] = await pool.query('SELECT * FROM est_crm_runs WHERE id = ?', [id]); if(!r.length) return { ok: false, error: 'not_found' }; if(r[0].undone_at) return { ok: false, error: 'already_undone' };
  const ch = JSON.parse(r[0].changes), now = Date.now();
  for(const c of ch.slice().reverse()){
    if(c.action === 'update'){ const cols = Object.keys(c.before); if(cols.length) await pool.query('UPDATE est_gcs SET ' + cols.map(k => k + ' = ?').join(', ') + ', updated_at = ?, updated_by = ? WHERE id = ?', cols.map(k => c.before[k]).concat([now, user.name || '', c.gcId])); }
    else if(c.action === 'create') await pool.query('UPDATE est_gcs SET active = 0, updated_at = ?, updated_by = ? WHERE id = ?', [now, user.name || '', c.gcId]);   // turned off, never deleted
    await pool.query('INSERT INTO est_gc_history (gc_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [c.gcId, now, user.id || null, user.name || '', user.username || null, 'update', JSON.stringify({ undo: 'CRM clean-up run ' + id })]);
  }
  await pool.query('UPDATE est_crm_runs SET undone_at = ? WHERE id = ?', [now, id]);
  return { ok: true, restored: ch.length };
}
module.exports = { scan, apply, runs, undo, phone, state, zip };
