// Merge older estimates that are pieces of one project (split bids). The lowest estimate number becomes the project; the other
// estimates are tucked under it (hidden from the lists, still open from the project's "Estimates in this project" card), their
// PDFs and files are filed on the project, and the project's amount is the total. Nothing is deleted, and every merge can be undone.
const fs = require('fs');
const path = require('path');

const sets = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'legacy-sets.json'), 'utf8'));
let ready = false;
async function ensure(pool){
  if(ready) return;
  await pool.query('CREATE TABLE IF NOT EXISTS est_legacy_sets (set_key VARCHAR(20) NOT NULL PRIMARY KEY, status VARCHAR(12) NOT NULL, members TEXT NULL, decided_by VARCHAR(120) NULL, decided_at BIGINT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS est_legacy_merges (set_key VARCHAR(20) NOT NULL PRIMARY KEY, master_id BIGINT NOT NULL, members TEXT NOT NULL, prev_amount DECIMAL(14,2) NOT NULL, prev_notes MEDIUMTEXT NULL, linked TEXT NULL, merged_by VARCHAR(120) NULL, merged_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN merged_into BIGINT NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_legacy_merges ADD COLUMN prev_doc LONGTEXT NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_legacy_merges ADD COLUMN doc_built TINYINT NOT NULL DEFAULT 0'); }catch(e){ /* already there */ }
  ready = true;
}
// ---- the project's own estimate: every piece's lines side by side, each tagged with the estimate it came from ----
const ALIAS = { Forklift: 'Machine' }, DEF = 'Structural Steel';
const lnScope = l => { const sc = l.scope || DEF; return ALIAS[sc] || sc; };
const r2 = n => Math.round(n * 100) / 100;
let taxTable = null; const legacyTax = n => { if(!taxTable){ try{ taxTable = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'legacy-tax.json'), 'utf8')); }catch(e){ taxTable = {}; } } return Number(taxTable[String(n)]) || 0; };
const pieceTax = (doc, legacy) => { const st = doc.scopeTax ? Object.values(doc.scopeTax).reduce((a, v) => a + (Number(v) || 0), 0) : (Number(doc.tax) || 0); return st > 0 ? r2(st) : legacyTax(legacy); };
function buildMasterDoc(parts){   // parts: [{ legacy, scope, doc }] master first
  const base = JSON.parse(JSON.stringify(parts[0].doc)), used = new Set(), lines = [], scopeTax = {}; let tax = 0;
  const nid = () => { let i; do{ i = Math.random().toString(36).slice(2, 9); }while(used.has(i)); used.add(i); return i; };
  for(const pt of parts){
    const d = JSON.parse(JSON.stringify(pt.doc)), t = pieceTax(d, pt.legacy), ls = (d.lines || []).filter(l => !l.fromEstimate || l.fromEstimate === pt.legacy);
    const by = {}; ls.forEach(l => { const k = lnScope(l); by[k] = (by[k] || 0) + (Number(l.amount) || 0); });
    const keys = Object.keys(by), all = keys.reduce((a, k) => a + by[k], 0); let left = t;
    keys.forEach((k, i) => { const v = i === keys.length - 1 ? r2(left) : r2(all ? t * by[k] / all : 0); scopeTax[k] = r2((scopeTax[k] || 0) + v); left = r2(left - v); });
    tax = r2(tax + t);
    ls.forEach(l => { l.fromEstimate = pt.legacy; l.id = used.has(l.id) || !l.id ? nid() : (used.add(l.id), l.id); (l.rows || []).forEach(r => { if(!r.id || used.has(r.id)){ r.id = nid(); } else used.add(r.id); }); lines.push(l); });
  }
  base.lines = lines; base.scopeTax = scopeTax; base.tax = tax;
  base.legacy = Object.assign({}, base.legacy, { mergedFrom: parts.map(x => ({ number: String(x.legacy), scope: x.scope || '' })) });
  return base;
}
// ~50 older bids came in without their tax (the PDF total is higher than the lines add up to). Put the PDF's tax back on the estimate.
function spreadTax(doc, t){
  const by = {}; (doc.lines || []).forEach(l => { const k = lnScope(l); by[k] = (by[k] || 0) + (Number(l.amount) || 0); });
  const keys = Object.keys(by), all = keys.reduce((a, k) => a + by[k], 0); let left = t; const st = {};
  keys.forEach((k, i) => { const v = i === keys.length - 1 ? r2(left) : r2(all ? t * by[k] / all : 0); st[k] = v; left = r2(left - v); });
  doc.tax = r2(t); if(keys.length > 1) doc.scopeTax = st; else delete doc.scopeTax;
}
async function fixTax(pool, user, dry){
  await ensure(pool);
  let table = {}; try{ table = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'legacy-tax.json'), 'utf8')); }catch(e){}
  const nums = Object.keys(table).filter(k => Number(table[k]) > 0); if(!nums.length) return { fixed: 0, checked: 0 };
  const [bids] = await pool.query(`SELECT id, legacy_number FROM est_bids WHERE legacy_number IN (${nums.map(() => '?').join(',')})`, nums);
  const [docs] = bids.length ? await pool.query(`SELECT bid_id, doc FROM est_estimates WHERE bid_id IN (${bids.map(() => '?').join(',')})`, bids.map(b => Number(b.id))) : [[]];
  const dm = new Map(docs.map(d => [Number(d.bid_id), d.doc])); let fixed = 0; const ex = [];
  for(const b of bids){
    let d = null; try{ d = JSON.parse(dm.get(Number(b.id))); }catch(e){} if(!d || !Array.isArray(d.lines) || (d.legacy && d.legacy.mergedFrom)) continue;
    const cur = d.scopeTax ? Object.values(d.scopeTax).reduce((a, v) => a + (Number(v) || 0), 0) : (Number(d.tax) || 0); if(cur > 0) continue;
    fixed++; if(ex.length < 8) ex.push('#' + b.legacy_number + ' +$' + table[String(b.legacy_number)]);
    if(!dry){ spreadTax(d, Number(table[String(b.legacy_number)])); await pool.query('UPDATE est_estimates SET doc = ?, updated_at = ? WHERE bid_id = ?', [JSON.stringify(d), Date.now(), b.id]); await hist(pool, Number(b.id), user, 'estimate', { what: ['Tax from the original PDF added back'], tax: table[String(b.legacy_number)] }); }
  }
  return { fixed, checked: bids.length, examples: ex };
}
async function buildFor(pool, user, key, force){
  const [r] = await pool.query('SELECT * FROM est_legacy_merges WHERE set_key = ?', [key]); if(!r.length) return { ok: false, error: 'not_merged' };
  const m = r[0], mem = JSON.parse(m.members); if(Number(m.doc_built) && !force) return { ok: true, skipped: true };
  const [docs] = await pool.query(`SELECT bid_id, doc FROM est_estimates WHERE bid_id IN (${mem.map(() => '?').join(',')})`, mem.map(x => x.id));
  const dm = new Map(docs.map(d => [Number(d.bid_id), d.doc])); const parts = [];
  const order = mem.slice().sort((a, b) => (a.id === Number(m.master_id) ? -1 : b.id === Number(m.master_id) ? 1 : Number(a.legacy) - Number(b.legacy)));
  for(const x of order){ let doc = null; try{ doc = JSON.parse(dm.get(x.id)); }catch(e){} if(!doc || !Array.isArray(doc.lines)) return { ok: false, error: 'no_estimate_for_' + x.legacy }; parts.push({ legacy: x.legacy, scope: x.scope, doc }); }
  if(parts.length < 2) return { ok: false, error: 'too_few' };
  const master = buildMasterDoc(parts), now = Date.now();
  if(!m.prev_doc) await pool.query('UPDATE est_legacy_merges SET prev_doc = ? WHERE set_key = ?', [dm.get(Number(m.master_id)), key]);
  await pool.query('UPDATE est_estimates SET doc = ?, updated_at = ? WHERE bid_id = ?', [JSON.stringify(master), now, m.master_id]);
  await pool.query('UPDATE est_legacy_merges SET doc_built = 1 WHERE set_key = ?', [key]);
  await hist(pool, Number(m.master_id), user, 'estimate', { what: ['Estimate rebuilt from ' + parts.length + ' merged estimates'], lines: master.lines.length });
  return { ok: true, lines: master.lines.length };
}
async function buildAll(pool, user){
  await ensure(pool); const [ms] = await pool.query('SELECT set_key FROM est_legacy_merges WHERE doc_built = 0'); let built = 0; const failed = [];
  for(const m of ms){ const r = await buildFor(pool, user, m.set_key); if(r.ok && !r.skipped) built++; else if(!r.ok) failed.push({ key: m.set_key, error: r.error }); }
  return { built, failed, pending: ms.length };
}
const scopeOf = n => (/Scope:\s*([^.\n]+)/.exec(n || '') || [, ''])[1].trim();

async function plan(pool, only){
  await ensure(pool);
  const all = sets().filter(s => !only || only.includes(s.key));
  const nums = [...new Set(all.flatMap(s => s.members))];
  const [rows] = nums.length ? await pool.query(`SELECT id, legacy_number, name, amount, status, project_id, deleted_at, merged_into, notes, bid_submitted FROM est_bids WHERE legacy_number IN (${nums.map(() => '?').join(',')})`, nums) : [[]];
  const by = new Map(rows.map(r => [String(r.legacy_number), r]));
  const [dec] = await pool.query('SELECT set_key, status, members FROM est_legacy_sets'); const dm = new Map(dec.map(d => [d.set_key, d]));
  const merge = [], skipped = [];
  for(const s of all){
    const d = dm.get(s.key);
    if(d && d.status === 'merged') { skipped.push({ key: s.key, reason: 'already merged' }); continue; }
    if(d && d.status === 'rejected') { skipped.push({ key: s.key, reason: 'marked not related' }); continue; }
    if(s.mixed) { skipped.push({ key: s.key, reason: 'different stores or GCs: left for review' }); continue; }
    const keep = d && d.members ? JSON.parse(d.members) : null;
    const mem = s.members.filter(n => !keep || keep.includes(n)).map(n => by.get(n)).filter(Boolean);
    if(mem.length < 2) { skipped.push({ key: s.key, reason: 'fewer than two estimates found' }); continue; }
    if(mem.some(r => r.status !== 'Legacy' || r.project_id || r.deleted_at || r.merged_into)) { skipped.push({ key: s.key, reason: 'one of them is already Won, Lost, handed off or hidden' }); continue; }
    mem.sort((a, b) => Number(a.legacy_number) - Number(b.legacy_number));
    merge.push({ key: s.key, master: Number(mem[0].id), masterLegacy: String(mem[0].legacy_number), members: mem.map(r => ({ id: Number(r.id), legacy: String(r.legacy_number), scope: scopeOf(r.notes), amount: Number(r.amount) })), total: Math.round(mem.reduce((t, r) => t + Number(r.amount), 0) * 100) / 100, prevAmount: Number(mem[0].amount) });
  }
  return { merge, skipped };
}
const hist = (pool, id, user, action, changes) => pool.query('INSERT INTO est_bid_history (bid_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, Date.now(), user.id || null, user.name || null, user.username || null, action, changes ? JSON.stringify(changes) : null]);

async function apply(pool, user, p){
  const now = Date.now(); let done = 0, filesLinked = 0;
  for(const m of p.merge){
    const pieces = m.members.filter(x => x.id !== m.master);
    const [mb] = await pool.query('SELECT amount, notes FROM est_bids WHERE id = ?', [m.master]);
    const prevNotes = mb[0].notes || '';
    // files: every piece's files are also filed on the project (same stored file, one more row)
    const [have] = await pool.query("SELECT sha256 FROM media_files WHERE entity_type = 'bid' AND entity_id = ?", [String(m.master)]); const sha = new Set(have.map(h => h.sha256)); const linked = [];
    for(const pc of pieces){
      const [fs_] = await pool.query("SELECT name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at FROM media_files WHERE entity_type = 'bid' AND entity_id = ? AND hidden = 0", [String(pc.id)]);
      for(const f of fs_){
        if(sha.has(f.sha256)) continue; sha.add(f.sha256);
        const [r] = await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
          ['bid', String(m.master), f.name, f.stored_name, f.mime, f.size, f.sha256, f.kind, ('From estimate #' + pc.legacy + (pc.scope ? ' (' + pc.scope + ')' : '') + (f.caption ? ': ' + f.caption : '')).slice(0, 500), f.uploaded_by, f.uploaded_by_name, f.uploaded_by_username, f.uploaded_at]);
        linked.push(Number(r.insertId)); filesLinked++;
      }
    }
    const line = 'Merged estimates: ' + m.members.map(x => '#' + x.legacy + (x.scope ? ' ' + x.scope : '') + ' $' + Math.round(x.amount).toLocaleString('en-US')).join('; ') + '.';
    await pool.query('UPDATE est_bids SET amount = ?, notes = ?, updated_at = ? WHERE id = ?', [m.total, (prevNotes ? prevNotes + '\n' : '') + line, now, m.master]);
    for(const pc of pieces){ await pool.query('UPDATE est_bids SET merged_into = ?, archived = 1, deleted_at = ?, updated_at = ? WHERE id = ?', [m.master, now, now, pc.id]); await hist(pool, pc.id, user, 'merged', { into: m.master }); }
    await hist(pool, m.master, user, 'merge', { pieces: pieces.map(x => x.legacy), total: m.total });
    await pool.query('INSERT INTO est_legacy_merges (set_key, master_id, members, prev_amount, prev_notes, linked, merged_by, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE master_id = VALUES(master_id), members = VALUES(members), prev_amount = VALUES(prev_amount), prev_notes = VALUES(prev_notes), linked = VALUES(linked), merged_by = VALUES(merged_by), merged_at = VALUES(merged_at)',
      [m.key, m.master, JSON.stringify(m.members), m.prevAmount, prevNotes, JSON.stringify(linked), user.name || '', now]);
    await pool.query("INSERT INTO est_legacy_sets (set_key, status, members, decided_by, decided_at) VALUES (?, 'merged', ?, ?, ?) ON DUPLICATE KEY UPDATE status = 'merged', decided_by = VALUES(decided_by), decided_at = VALUES(decided_at)", [m.key, JSON.stringify(m.members.map(x => x.legacy)), user.name || '', now]);
    await buildFor(pool, user, m.key).catch(e => console.error('[legacySets] build', m.key, e.message));
    done++;
  }
  return { sets: done, filesLinked };
}
async function undo(pool, user, key){
  await ensure(pool);
  const [r] = await pool.query('SELECT * FROM est_legacy_merges WHERE set_key = ?', [key]); if(!r.length) return { ok: false, error: 'not_merged' };
  const m = r[0], mem = JSON.parse(m.members), now = Date.now();
  for(const x of mem){ if(x.id === Number(m.master_id)) continue; await pool.query('UPDATE est_bids SET merged_into = NULL, archived = 0, deleted_at = NULL, updated_at = ? WHERE id = ?', [now, x.id]); await hist(pool, x.id, user, 'unmerged', null); }
  await pool.query('UPDATE est_bids SET amount = ?, notes = ?, updated_at = ? WHERE id = ?', [m.prev_amount, m.prev_notes || '', now, m.master_id]);
  if(m.prev_doc) await pool.query('UPDATE est_estimates SET doc = ?, updated_at = ? WHERE bid_id = ?', [m.prev_doc, now, m.master_id]);
  const linked = JSON.parse(m.linked || '[]');
  if(linked.length) await pool.query("UPDATE media_files SET hidden = 1, hidden_by_name = ?, hidden_at = ?, hidden_reason = 'Merge undone' WHERE id IN (?)", [user.name || '', now, linked]);
  await hist(pool, Number(m.master_id), user, 'unmerge', null);
  await pool.query('DELETE FROM est_legacy_merges WHERE set_key = ?', [key]);
  await pool.query("UPDATE est_legacy_sets SET status = 'open', decided_by = ?, decided_at = ? WHERE set_key = ?", [user.name || '', now, key]);
  return { ok: true };
}

// The estimate PDF of each piece of a merged project goes under the kind "Splits" in Media & Documents (the bubble that lists every split, each downloadable).
// A file counts when it is a PDF in Bid documents / Other whose name carries one of the project's estimate numbers. Nothing is hidden, moved or deleted: only its kind changes.
async function tagSplits(pool, dry){
  const [mg] = await pool.query('SELECT master_id, members FROM est_legacy_merges'); let n = 0; const ex = [];
  for(const m of mg){ let mem = []; try{ mem = JSON.parse(m.members); }catch(e){} if(mem.length < 2) continue;
    const ids = [...new Set([String(m.master_id), ...mem.map(x => String(x.id))])], nums = mem.map(x => String(x.legacy));
    const [rows] = await pool.query("SELECT id, name, kind FROM media_files WHERE entity_type = 'bid' AND entity_id IN (" + ids.map(() => '?').join(',') + ") AND hidden = 0 AND kind IN ('Bid documents', 'Other') AND LOWER(name) LIKE '%.pdf'", ids);
    const hit = rows.filter(r => nums.some(k => new RegExp('(^|[^0-9])' + k + '([^0-9]|$)').test(r.name)));
    if(!hit.length) continue; n += hit.length; if(ex.length < 6) ex.push(hit[0].name);
    if(!dry) await pool.query("UPDATE media_files SET kind = 'Splits' WHERE id IN (" + hit.map(() => '?').join(',') + ')', hit.map(r => r.id));
  }
  return { tagged: n, examples: ex };
}


// Legacy projects: an estimate PDF for every piece that has none filed under Splits yet, made from the estimate data the piece already carries.
// These are marked "rebuilt" in the file name and caption, because they are not the original PDF that went to the customer. Nothing is replaced or deleted.
function pieceFromDoc(doc, legacy, scope, fallbackDate){
  const used = l => !l.skey || Number(l.amount) > 0 || (l.rows || []).some(r => !(r && r.catalogId && Number(r.qty) === 0) && String(r.text || '').trim());
  const ls = (doc.lines || []).filter(used), names = [...new Set(ls.map(lnScope))], total = pieceTax(doc, legacy);
  const subs = names.map(n => r2(ls.filter(l => lnScope(l) === n).reduce((a, l) => a + (Number(l.amount) || 0), 0))), allSub = subs.reduce((a, v) => a + v, 0);
  let left = total; const groups = names.map((n, i) => { const t = names.length === 1 ? total : (doc.scopeTax && doc.scopeTax[n] != null ? r2(doc.scopeTax[n]) : (i === names.length - 1 ? r2(left) : r2(allSub ? total * subs[i] / allSub : 0))); left = r2(left - t);
    return { scope: n, sub: subs[i], tax: t, total: r2(subs[i] + t), lines: ls.filter(l => lnScope(l) === n).map(l => ({ title: l.title || '', amount: Number(l.amount) || 0, rows: (l.rows || []).map(r => ({ text: r.text || '', head: !!r.head, catalogId: r.catalogId, qty: r.qty })) })) }; });
  const sub = r2(allSub);
  return { number: 'Legacy #' + legacy, label: scope || '', date: String(doc.date || fallbackDate || '').slice(0, 10), preparedFor: doc.preparedFor || {}, notes: Array.isArray(doc.notes) ? doc.notes : [], groups, sub, tax: r2(total), total: r2(sub + total) };
}
async function rebuildSplitPdfs(pool, user, dry){
  await ensure(pool); const crypto = require('crypto'), pdf = require('./estimatePdf');
  const DIR = process.env.FILES_DIR || path.join(__dirname, '..', 'data', 'files'); const [mg] = await pool.query('SELECT master_id, members, prev_doc FROM est_legacy_merges'); let n = 0; const ex = [];
  for(const m of mg){ let mem = []; try{ mem = JSON.parse(m.members); }catch(e){} if(mem.length < 2) continue;
    const [have] = await pool.query("SELECT name FROM media_files WHERE entity_type = 'bid' AND entity_id = ? AND hidden = 0 AND kind = 'Splits'", [String(m.master_id)]);
    const [docs] = await pool.query('SELECT bid_id, doc FROM est_estimates WHERE bid_id IN (' + mem.map(() => '?').join(',') + ')', mem.map(x => x.id)); const dm = new Map(docs.map(d => [Number(d.bid_id), d.doc]));
    const [bd] = await pool.query('SELECT id, bid_submitted FROM est_bids WHERE id IN (' + mem.map(() => '?').join(',') + ')', mem.map(x => x.id)); const sm = new Map(bd.map(b => [Number(b.id), b.bid_submitted]));
    for(const x of mem){
      if(have.some(h => new RegExp('(^|[^0-9])' + x.legacy + '([^0-9]|$)').test(h.name))) continue;
      let raw = Number(x.id) === Number(m.master_id) && m.prev_doc ? m.prev_doc : dm.get(Number(x.id)), doc = null; try{ doc = JSON.parse(raw); }catch(e){} if(!doc || !Array.isArray(doc.lines) || !doc.lines.length) continue;
      n++; if(ex.length < 6) ex.push('#' + x.legacy + (x.scope ? ' ' + x.scope : '')); if(dry) continue;
      const buf = await pdf.render(pieceFromDoc(doc, x.legacy, x.scope, sm.get(Number(x.id)))), sha = crypto.createHash('sha256').update(buf).digest('hex');
      await fs.promises.mkdir(DIR, { recursive: true }); const stored = Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex') + '.pdf'; await fs.promises.writeFile(path.join(DIR, stored), buf, { flag: 'wx' });
      const nm = ('Estimate #' + x.legacy + (x.scope ? ' - ' + x.scope : '') + ' (rebuilt).pdf').replace(/[^\w.\- ()&,#+]/g, '_').slice(0, 180);
      await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
        ['bid', String(m.master_id), nm, stored, 'application/pdf', buf.length, sha, 'Splits', 'Rebuilt from the estimate data (the original PDF was not found)', user.id || null, user.name || '', user.username || null, Date.now()]);
    }
  }
  return { built: n, builtExamples: ex };
}

module.exports = { sets, ensure, plan, apply, undo, scopeOf, buildMasterDoc, buildFor, buildAll, fixTax, tagSplits, rebuildSplitPdfs, pieceFromDoc };
