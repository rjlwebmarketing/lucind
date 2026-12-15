// Catalog from history (Builder only). Reads every bid's estimate (legacy and current) and proposes:
//   - NEW catalog items: materials that appear with a "Stock#:" on estimates, standard outline items, and services that keep coming back (Tank Rental, Crane Rental...)
//   - PRICES for items with none, from what Lucas actually charged (recent median, falling back to all-time)
//   - price DIFFERENCES between the catalog and the history (listed only, never changed)
//   - Title Case names
// Every item with history also gets a "history" line (bids, median, range, last price). Preview first; each run can be undone. Nothing is deleted.
const fs = require('fs'), path = require('path');
let ready = false;
async function ensure(pool){
  if(ready) return;
  await pool.query('CREATE TABLE IF NOT EXISTS est_catalog_stats (item_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, n INT NOT NULL, min_p DECIMAL(14,2) NULL, p25 DECIMAL(14,2) NULL, median DECIMAL(14,2) NULL, p75 DECIMAL(14,2) NULL, max_p DECIMAL(14,2) NULL, last_p DECIMAL(14,2) NULL, last_date VARCHAR(10) NULL, recent_median DECIMAL(14,2) NULL, basis VARCHAR(12) NULL, computed_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS est_catalog_runs (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, at BIGINT NOT NULL, by_name VARCHAR(120) NULL, summary TEXT NULL, changes MEDIUMTEXT NOT NULL, undone_at BIGINT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  ready = true;
}
const r2 = n => Math.round(n * 100) / 100;
// Capitalise the first letter of every word (and after / - ( "), leaving the rest as typed so TPO, RTU, AHU stay as they are.
const ACRO = new Set('TPO RTU AHU HVAC CMU EPDM PVC HSS SDS VTR OSB LLC USA OSHA AISC ASTM NC TN GA FL ID PSI GC PM'.split(' '));
function titleCase(s){
  let t = String(s || '');
  if(t && !/[a-z]/.test(t)) t = t.replace(/\S+/g, tok => /\d/.test(tok) ? tok : tok.replace(/[A-Za-z][A-Za-z']*/g, w => ACRO.has(w) ? w : w.toLowerCase()));   // a SHOUTED name: lower it first, keep known acronyms (TPO, RTU...)
  return t.replace(/(^|[\s\/\-("“])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}
const norm = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const q = (arr, p) => { if(!arr.length) return null; const a = arr.slice().sort((x, y) => x - y), i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return r2(a[lo] + (a[hi] - a[lo]) * (i - lo)); };
function stats(obs){   // obs: [{p, d}]
  const ps = obs.map(o => o.p).filter(p => p > 0); if(!ps.length) return null;
  const cut = new Date(); cut.setFullYear(cut.getFullYear() - 2); const cd = cut.toISOString().slice(0, 10), rec = obs.filter(o => o.p > 0 && o.d && o.d >= cd).map(o => o.p);
  const last = obs.filter(o => o.p > 0).sort((a, b) => String(b.d || '').localeCompare(String(a.d || '')))[0];
  return { n: ps.length, min: r2(Math.min(...ps)), p25: q(ps, .25), median: q(ps, .5), p75: q(ps, .75), max: r2(Math.max(...ps)), last: last.p, lastDate: last.d || '', recent: rec.length >= 3 ? q(rec, .5) : null, basis: rec.length >= 3 ? 'recent' : 'all' };
}
const useP = st => st.recent != null ? st.recent : st.median;
const STOCK_RE = /^\s*Stock#:\s*(\S+)\s*-\s*(.+)$/i;
const STRUCT = require('./structure').STRUCT;
const SCOPE_OF_KEY = Object.fromEntries(STRUCT.map(s => [s.key, s.scope]));
const cleanTitle = t => String(t || '').replace(/\s*[-–]\s*(qty|supply only|no coatings?).*$/i, '').replace(/\s*\*{2,}.*$/, '').replace(/\s+/g, ' ').trim();


// Everything the bids say about one catalog item: where it was used, at what price, and how those bids turned out.
async function itemUses(pool, id){
  const [[it]] = [await pool.query('SELECT * FROM est_catalog WHERE id = ?', [id]).then(r => r[0])]; if(!it) return null;
  const nm = norm(it.name), sk = it.stock_no ? norm(it.stock_no) : '';
  const [built] = await pool.query('SELECT master_id FROM est_legacy_merges WHERE doc_built = 1').catch(() => [[]]);
  const [mgp] = await pool.query('SELECT id, merged_into FROM est_bids WHERE merged_into IS NOT NULL').catch(() => [[]]);
  const bset = new Set(built.map(x => Number(x.master_id))), skip = new Set(mgp.filter(p => bset.has(Number(p.merged_into))).map(p => Number(p.id)));
  const [docs] = await pool.query('SELECT b.id, b.name, b.customer, b.status, b.bid_submitted, b.decided_on, b.bid_due, b.created_at, e.doc FROM est_bids b JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL OR b.merged_into IS NOT NULL');
  const uses = [];
  for(const b of docs){
    if(skip.has(Number(b.id))) continue; let doc = null; try{ doc = JSON.parse(b.doc); }catch(e){} if(!doc || !Array.isArray(doc.lines)) continue;
    const d = String(b.bid_submitted || b.decided_on || b.bid_due || (b.created_at ? new Date(Number(b.created_at)).toISOString().slice(0, 10) : '') || '').slice(0, 10);
    for(const l of doc.lines){
      const rows = (l.rows || []).filter(r => r && String(r.text || '').trim()), amt = Number(l.amount) || 0, m = l.map || {};
      let hit = null;
      for(const r of rows){ if(Number(r.catalogId) === Number(id) && Number(r.price) > 0){ hit = { p: Number(r.price), q: Number(r.qty) || null, kind: 'unit' }; break; } }
      if(!hit && m.item && norm(m.item) === nm && amt > 0) hit = { p: amt, q: null, kind: 'line' };
      if(!hit){ const sr = rows.map(r => STOCK_RE.exec(r.text)).filter(Boolean); if(sr.length === 1 && sk && norm(sr[0][1]) === sk && amt > 0) hit = { p: amt, q: null, kind: 'line' }; }
      if(hit) uses.push({ bidId: b.id, bid: b.name, customer: b.customer || '', status: b.status, date: d, price: hit.p, qty: hit.q, kind: hit.kind });
    }
  }
  uses.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return { uses };
}

async function gather(pool){
  const [items] = await pool.query('SELECT * FROM est_catalog');
  let built = new Set(); try{ const [mg] = await pool.query('SELECT master_id FROM est_legacy_merges WHERE doc_built = 1'); built = new Set(mg.map(x => Number(x.master_id))); }catch(e){}
  const [mgp] = await pool.query('SELECT id, merged_into FROM est_bids WHERE merged_into IS NOT NULL').catch(() => [[]]);
  const skipPieces = new Set(mgp.filter(p => built.has(Number(p.merged_into))).map(p => Number(p.id)));   // their lines live in the combined estimate already
  const [docs] = await pool.query('SELECT b.id, b.bid_submitted, b.decided_on, b.created_at, e.doc FROM est_bids b JOIN est_estimates e ON e.bid_id = b.id WHERE b.deleted_at IS NULL OR b.merged_into IS NOT NULL');
  const byStock = new Map(), byName = new Map(); items.forEach(i => { if(i.stock_no) byStock.set(norm(i.stock_no), i); byName.set(norm(i.name), i); });
  const obs = new Map(), cand = new Map(), svc = new Map(); let bids = 0, lines = 0;
  const add = (m, k, o) => { const a = m.get(k) || []; a.push(o); m.set(k, a); };
  for(const b of docs){
    if(skipPieces.has(Number(b.id))) continue; let doc = null; try{ doc = JSON.parse(b.doc); }catch(e){} if(!doc || !Array.isArray(doc.lines)) continue; bids++;
    const d = String(b.bid_submitted || b.decided_on || (b.created_at ? new Date(Number(b.created_at)).toISOString().slice(0, 10) : '') || '').slice(0, 10);
    for(const l of doc.lines){
      lines++; const rows = (l.rows || []).filter(r => r && String(r.text || '').trim());
      for(const r of rows){ if(r.catalogId && Number(r.price) > 0){ const it = items.find(x => Number(x.id) === Number(r.catalogId)); if(it) add(obs, Number(it.id), { p: Number(r.price), d, real: true }); } }   // a real unit price from a current estimate
      const stockRows = rows.map(r => STOCK_RE.exec(r.text)).filter(Boolean), bodyRows = rows.filter(r => !r.head && !STOCK_RE.test(r.text) && !r.catalogId);
      const m = l.map || {}, amt = Number(l.amount) || 0;
      if(m.item){ const it = byName.get(norm(m.item)); if(it && amt > 0) add(obs, Number(it.id), { p: amt, d }); else if(!it) add(svc, 'map:' + norm(m.item), { name: m.item, key: l.skey, amt, d, bid: b.id }); }
      else if(!stockRows.length && amt > 0 && l.skey !== 'GENERAL'){ const t = cleanTitle(l.title); if(t && t.length <= 60) add(svc, 'svc:' + norm(t), { name: t, key: l.skey || '', amt, d, bid: b.id }); }
      for(const sr of stockRows){ const k = norm(sr[1]); const it = byStock.get(k);
        const one = stockRows.length === 1 && amt > 0;   // a line priced for one material: its price is that material's line price
        if(it){ if(one) add(obs, Number(it.id), { p: amt, d }); }
        else { const c = cand.get(k) || { stock: sr[1], desc: sr[2].trim(), obs: [], n: 0 }; c.n++; if(one) c.obs.push({ p: amt, d }); cand.set(k, c); } }
    }
  }
  return { items, obs, cand, svc, bids, lines, byName };
}

async function scan(pool){
  await ensure(pool); const g = await gather(pool), out = { adds: [], prices: [], diffs: [], titles: [], bidsSeen: g.bids, linesSeen: g.lines };
  const active = g.items;
  for(const it of active){ const nt = titleCase(it.name); if(nt !== it.name) out.titles.push({ key: 'title:' + it.id, id: Number(it.id), from: it.name, to: nt });
    const st = g.obs.has(Number(it.id)) ? stats(g.obs.get(Number(it.id))) : null; if(!st) continue; const cur = it.unit_price == null ? null : Number(it.unit_price), want = useP(st);
    if(!cur || cur <= 0){ out.prices.push({ key: 'price:' + it.id, id: Number(it.id), name: it.name, price: want, n: st.n, min: st.min, max: st.max, basis: st.basis, last: st.last, lastDate: st.lastDate }); }
    else if(st.n >= 3 && Math.abs(want - cur) / cur > 0.25) out.diffs.push({ id: Number(it.id), name: it.name, catalog: cur, history: want, n: st.n, basis: st.basis }); }
  const stockHave = new Set(active.map(i => norm(i.stock_no)).filter(Boolean)); const nameHave = new Set(active.map(i => norm(i.name)));
  for(const [k, c] of g.cand){ if(c.n < 2 || stockHave.has(k)) continue; const st = stats(c.obs); const nm = titleCase(c.desc.replace(/\s*\((bulk stock)\)\s*$/i, '').slice(0, 120));
    out.adds.push({ key: 'new:stock:' + k, name: nm, category: 'Materials', stockNo: c.stock, description: c.desc, unit: 'ea', price: st ? useP(st) : null, bids: c.n, priced: st ? st.n : 0, min: st && st.min, max: st && st.max, basis: st && st.basis, why: 'material with a Stock# on ' + c.n + ' estimates' }); }
  // Services: lines the outline already recognises ("map:") are real items. A free-typed title ("svc:") is only trusted when it is plainly a service (rental, transport, crane...)
  // and is not a place name, a fragment of a sentence or a section heading, because those showed up as junk items ("Beach, FL", "Be Separated").
  const SERVICE_WORD = /\b(rental|rent|crane|forklift|lift|transport|delivery|pick ?up|mobilization|welding|permit|inspection|testing|scaffold|dumpster|disposal|travel|per diem|engineering|bond)\b/i;
  const JUNK = /(,\s*[A-Z]{2}\b)|#|\b(separated|operations|subcontractor|profit|overhead|total|subtotal|alternate|option|note|notes|exclusions?|included|see)\b|^(be|to|and|or|the|a|of|for|with|per|see)\b/i;
  for(const [k, arr] of g.svc){ if(arr.length < 3 || nameHave.has(k.replace(/^(map|svc):/, ''))) continue;
    if(k.startsWith('svc:') && (!SERVICE_WORD.test(arr[0].name) || JUNK.test(arr[0].name) || new Set(arr.map(a => a.bid)).size < 3)) continue; const st = stats(arr.map(a => ({ p: a.amt, d: a.d }))); const nm = titleCase(arr[0].name), key = arr[0].key;
    out.adds.push({ key: 'new:' + k, name: nm, category: /rental|crane|forklift|tank|transport|delivery|pickup/i.test(nm) ? 'Transport' : (SCOPE_OF_KEY[key] === 'Roofing' ? 'Installation' : 'Fabrication'), stockNo: '', description: '', unit: 'ea', price: st ? useP(st) : null, bids: arr.length, priced: st ? st.n : 0, min: st && st.min, max: st && st.max, basis: st && st.basis, section: key || '', why: 'appears on ' + arr.length + ' estimates' }); }
  out.adds.sort((a, b) => b.bids - a.bids); out.prices.sort((a, b) => b.n - a.n); out.diffs.sort((a, b) => b.n - a.n);
  const st = new Map(); for(const [id, o] of g.obs){ const s = stats(o); if(s) st.set(id, s); } out.withHistory = st.size;
  return out;
}

async function apply(pool, user, keys){
  await ensure(pool); const want = new Set(keys || []), sc = await scan(pool), g = await gather(pool), now = Date.now(), changes = []; let nt = 0, np = 0, na = 0;
  for(const t of sc.titles){ if(!want.has(t.key)) continue; await pool.query('UPDATE est_catalog SET name = ?, updated_at = ?, updated_by = ? WHERE id = ?', [t.to, now, user.name || '', t.id]); changes.push({ a: 'name', id: t.id, before: t.from }); nt++; }
  for(const p of sc.prices){ if(!want.has(p.key)) continue; const [cur] = await pool.query('SELECT unit_price FROM est_catalog WHERE id = ?', [p.id]); if(!cur.length || (cur[0].unit_price != null && Number(cur[0].unit_price) > 0)) continue;
    await pool.query('UPDATE est_catalog SET unit_price = ?, updated_at = ?, updated_by = ? WHERE id = ?', [p.price, now, user.name || '', p.id]); changes.push({ a: 'price', id: p.id, before: cur[0].unit_price }); np++; }
  const sectionOf = k => (STRUCT.find(s => s.key === k) || {}).key || '';
  for(const a of sc.adds){ if(!want.has(a.key)) continue;
    const [r] = await pool.query('INSERT INTO est_catalog (category, name, stock_no, description, unit, unit_price, taxable, notes, source, active, created_at, updated_at, updated_by, sections) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?, ?, ?)',
      [a.category, a.name.slice(0, 200), a.stockNo || null, a.description || null, a.unit, a.price, '', 'Bid history', now, now, user.name || '', a.section ? sectionOf(a.section) || null : null]);
    changes.push({ a: 'create', id: Number(r.insertId) }); na++; }
  // history lines for every item that has observations (recomputed; harmless to repeat)
  const [items] = await pool.query('SELECT id, name, stock_no FROM est_catalog'); const g2 = await gather(pool);
  for(const it of items){ const o = g2.obs.get(Number(it.id)); const s = o && stats(o); if(!s) continue;
    await pool.query('REPLACE INTO est_catalog_stats (item_id, n, min_p, p25, median, p75, max_p, last_p, last_date, recent_median, basis, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [it.id, s.n, s.min, s.p25, s.median, s.p75, s.max, s.last, s.lastDate || null, s.recent, s.basis, now]); }
  if(!changes.length) return { ok: true, titles: 0, prices: 0, added: 0, statsRefreshed: true };
  const [run] = await pool.query('INSERT INTO est_catalog_runs (at, by_name, summary, changes) VALUES (?, ?, ?, ?)', [now, user.name || '', na + ' added, ' + np + ' prices filled, ' + nt + ' titles', JSON.stringify(changes)]);
  return { ok: true, titles: nt, prices: np, added: na, runId: Number(run.insertId) };
}
async function runs(pool){ await ensure(pool); const [r] = await pool.query('SELECT id, at, by_name, summary, undone_at FROM est_catalog_runs ORDER BY id DESC LIMIT 10'); return r.map(x => ({ id: Number(x.id), at: Number(x.at), by: x.by_name, summary: x.summary, undone: !!x.undone_at })); }
async function undo(pool, user, id){
  await ensure(pool); const [r] = await pool.query('SELECT * FROM est_catalog_runs WHERE id = ?', [id]); if(!r.length) return { ok: false, error: 'not_found' }; if(r[0].undone_at) return { ok: false, error: 'already_undone' };
  const ch = JSON.parse(r[0].changes), now = Date.now();
  for(const c of ch.slice().reverse()){
    if(c.a === 'name') await pool.query('UPDATE est_catalog SET name = ?, updated_at = ?, updated_by = ? WHERE id = ?', [c.before, now, user.name || '', c.id]);
    else if(c.a === 'price') await pool.query('UPDATE est_catalog SET unit_price = ?, updated_at = ?, updated_by = ? WHERE id = ?', [c.before == null ? null : c.before, now, user.name || '', c.id]);
    else if(c.a === 'create') await pool.query('UPDATE est_catalog SET active = 0, updated_at = ?, updated_by = ? WHERE id = ?', [now, user.name || '', c.id]);   // trashed, never deleted
  }
  await pool.query('UPDATE est_catalog_runs SET undone_at = ? WHERE id = ?', [now, id]); return { ok: true, restored: ch.length };
}
async function statsMap(pool){ await ensure(pool); const [r] = await pool.query('SELECT * FROM est_catalog_stats'); return new Map(r.map(x => [Number(x.item_id), { n: Number(x.n), min: Number(x.min_p), median: Number(x.median), p25: Number(x.p25), p75: Number(x.p75), max: Number(x.max_p), last: Number(x.last_p), lastDate: x.last_date || '', recent: x.recent_median == null ? null : Number(x.recent_median), basis: x.basis || '' }])); }
module.exports = { itemUses, scan, apply, runs, undo, statsMap, titleCase, stats };
