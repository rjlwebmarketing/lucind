// Hand-off: a Won bid becomes a PM project, with everything the Estimator already knows carried over, so nobody retypes it.
//   - the project gets customer / store # / address / dates from the bid, and the original contract from the estimate
//   - the contract is LOCKED (money.contract.locked): a PM save can't change it (see pm/lib/money.js protectContract);
//     the PM adds change orders / addendums / additions beside it instead
//   - every estimate line is part of the contract, including ADD lines (in Estimate #1961 the ADD 01 line is inside the sold total);
//     an ADD label is kept on the line as wording only
// The board is one JSON document (board_data), so this writes it the same safe way every other save does: compare-and-swap on the revision.
const crypto = require('crypto');
const pool = require('../config/db');
const projects = require('../pm/lib/projects');
const moneyLib = require('../pm/lib/money');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const rid = p => p + '_' + crypto.randomBytes(4).toString('hex');

const DEF_SCOPE = 'Structural Steel';
// an outline section nobody used (header only, no price, only quantity-0 catalog rows) is not part of the contract
const rowLive = r => !(r && r.catalogId && Number(r.qty) === 0);
const usedLine = l => !l.skey || Number(l.amount) > 0 || (l.rows || []).some(r => rowLive(r) && String(r.text || '').trim());
const lineScope = l => String(l.scope || DEF_SCOPE).slice(0, 80);
const isGenL = l => !!l && l.kind === 'general';
// General (mobilization, fuel, man-days, admin) is priced per tab: the Master has its own General for the whole job, and each scope tab (a split) has its own General line(s) marked forScope.
// The Master is its own price on purpose: doing everything together does not cost the same as the parts added up.
function shareOut(total, weights){   // only for an older estimate that has no scope tabs yet: General shared by each scope's own lines
  const n = weights.length, sum = weights.reduce((a, w) => a + w, 0), out = []; let left = r2(total);
  weights.forEach((w, i) => { const v = i === n - 1 ? left : r2(sum > 0 ? total * w / sum : total / n); out.push(v); left = r2(left - v); });
  return out;
}
// Pure: the estimate priced two ways. `master` = the whole job. `scopes` = each scope on its own (own lines + that scope's own General), each with its own tax.
function pricing(doc){
  const used = (Array.isArray(doc.lines) ? doc.lines : []).filter(usedLine), ml = used.filter(l => !l.forScope), sg = used.filter(l => isGenL(l) && l.forScope);
  const rest = ml.filter(l => !isGenL(l)), gen = rest.length ? ml.filter(isGenL) : [], ls = rest.length ? rest : ml;
  const names = [...new Set(ls.map(lineScope))], multi = names.length > 1;
  const own = names.map(n => r2(ls.filter(l => lineScope(l) === n).reduce((a, l) => a + (Number(l.amount) || 0), 0)));
  const G = r2(gen.reduce((a, l) => a + (Number(l.amount) || 0), 0)), fb = shareOut(G, own);
  const scopes = names.map((name, i) => {
    const sGen = multi ? sg.filter(l => l.forScope === name) : [], has = sGen.length > 0, g = !multi ? G : has ? r2(sGen.reduce((a, l) => a + (Number(l.amount) || 0), 0)) : fb[i];
    const mTax = multi ? r2((doc.scopeTax || {})[name]) : r2(doc.tax), sTax = multi ? r2(((doc.splitTax || {})[name] != null ? doc.splitTax[name] : (doc.scopeTax || {})[name])) : r2(doc.tax), sub = r2(own[i] + g);
    return { scope: name, own: own[i], general: g, hasSplit: has, subtotal: sub, tax: sTax, total: r2(sub + sTax), masterTax: mTax, lines: ls.filter(l => lineScope(l) === name).length };
  });
  const mSub = r2(own.reduce((a, v) => a + v, 0) + G), mTax = r2(scopes.reduce((a, x) => a + x.masterTax, 0));
  return { multi, scopes, master: { general: G, subtotal: mSub, tax: mTax, total: r2(mSub + mTax) } };
}
// Pure: each scope's own price (a split). One scope: the estimate tax is that scope's tax.
function scopeBreak(doc){ return pricing(doc).scopes; }

// Pure: the estimate document -> the contract block that lives on project.money.
// `scopes` (optional array of scope names) hands off only those scopes: a partial award. Every scope (or none named) = the whole job, at the Master price.
function contractFrom(bid, doc, who, now, scopes){
  const P = pricing(doc), all = P.scopes, pick = Array.isArray(scopes) && scopes.length ? all.filter(x => scopes.includes(x.scope)) : all;
  const multi = all.length > 1, whole = !multi || pick.length === all.length, keep = new Set(pick.map(x => x.scope));
  const used = (doc.lines || []).filter(usedLine), ml = used.filter(l => !l.forScope), rest = ml.filter(l => !isGenL(l)), gen = rest.length ? ml.filter(isGenL) : [], sg = used.filter(l => isGenL(l) && l.forScope), src = [];
  if(!multi) used.filter(l => !l.forScope && keep.has(lineScope(l))).forEach(l => src.push({ l, amount: r2(l.amount), scope: lineScope(l) }));
  else if(whole){ gen.forEach(l => src.push({ l, amount: r2(l.amount), scope: 'General' })); rest.forEach(l => src.push({ l, amount: r2(l.amount), scope: lineScope(l) })); }
  else{
    const G = r2(gen.reduce((a, l) => a + (Number(l.amount) || 0), 0));
    pick.forEach(x => {
      if(x.hasSplit) sg.filter(l => l.forScope === x.scope).forEach(l => src.push({ l, amount: r2(l.amount), scope: x.scope }));
      else if(gen.length && x.general > 0){ let run = 0; gen.forEach((g, gi) => { const amt = gi === gen.length - 1 ? r2(x.general - run) : r2(G ? (Number(g.amount) || 0) * x.general / G : 0); run = r2(run + amt); src.push({ l: g, amount: amt, scope: x.scope }); }); }
      rest.filter(l => lineScope(l) === x.scope).forEach(l => src.push({ l, amount: r2(l.amount), scope: x.scope }));
    });
  }
  const lines = src.map(({ l, amount, scope }, i) => {
    const o = { id: rid('cl'), estLineId: String(l.id || ''), no: i + 1, title: String(l.title || '').slice(0, 400), amount, rows: (l.rows || []).filter(rowLive).map(r => ({ text: String(r.text || '').slice(0, 600), head: !!r.head })) };
    o.payAppTitle = o.title;   // what the pay app calls it; the PM-side wording can be shortened later without touching the estimate wording
    if(multi) o.scope = scope;
    if(l.alt) o.label = String(l.alt).slice(0, 80);
    return o;
  });
  const subtotal = r2(lines.reduce((a, l) => a + l.amount, 0)), tax = whole && multi ? P.master.tax : r2(pick.reduce((a, x) => a + x.tax, 0));
  const c = {
    locked: true, whole,
    source: { bidId: Number(bid.id), estimateNumber: String(doc.number || ''), estimateDate: String(doc.date || ''), handedOffAt: now, handedOffBy: who },
    lines, subtotal, tax, total: r2(subtotal + tax),
    preparedFor: doc.preparedFor || null, notes: Array.isArray(doc.notes) ? doc.notes.slice(0, 40) : []
  };
  if(multi){
    if(whole){ c.scopes = (P.master.general > 0 ? [{ scope: 'General', subtotal: P.master.general, tax: 0, total: P.master.general }] : []).concat(all.map(x => ({ scope: x.scope, subtotal: x.own, tax: x.masterTax, total: r2(x.own + x.masterTax) }))); }
    else c.scopes = pick.map(x => ({ scope: x.scope, subtotal: x.subtotal, tax: x.tax, total: x.total }));
  }
  return c;
}

// Pure: the PM project for a bid.
function projectFrom(bid, contract, now, sow){
  const money = { contractOriginal: contract.total, percentComplete: 0, changeOrders: [], payApps: [], subDeals: [], notes: '', contract };
  return {
    id: rid('proj'), code: bid.project_code || undefined, name: bid.name || '', customer: bid.customer || '', storeNumber: bid.store_number || '', address: bid.address || '',
    city: bid.city || '', state: bid.state || '', lat: bid.lat == null ? undefined : Number(bid.lat), lon: bid.lon == null ? undefined : Number(bid.lon),
    status: 'Not Urgent', plannedStart: bid.start_date || '', plannedEnd: bid.end_date || '', notes: '', blockers: [], assignedIds: [], requiredSkills: [], phases: [], contacts: [],
    fromBidId: Number(bid.id), money
  };
}
function withSow(project, sow, who, now){
  if(sow && sow.tasks.length) project.sow = sowFrom(sow, who, now);
  return project;
}
// Pure: the Estimator's Scope of Work -> the project's task list, every task at 0%.
function sowFrom(sow, who, now){
  return { source: { handedOffAt: now, handedOffBy: who }, tasks: sow.tasks.map((t, i) => ({ id: rid('sw'), no: i + 1, title: String(t.title || '').slice(0, 200), detail: String(t.detail || '').slice(0, 2000), pct: 0 })) };
}

async function readBoard(){
  const [rows] = await pool.query('SELECT data_json, revision FROM board_data WHERE id = 1').catch(() => [[]]);
  if(!rows.length) return { row: null, board: { projects: [], people: [], revision: 0 } };
  return { row: rows[0], board: JSON.parse(rows[0].data_json) };
}

// Adds the project to the board. Returns { projectId, code }.
async function addToBoard(project, role){
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard();
    const next = structuredClone(cur.board);
    next.projects = Array.isArray(next.projects) ? next.projects : [];
    next.projects.push(structuredClone(project));
    const pre = project.code ? { [project.id]: project.code } : null;   // the bid's own number carries over to the project
    const st = projects.stampBoard(cur.board, next, Date.now(), { presetCodes: pre, allowSow: true });
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    let ok = false;
    if(!cur.row){
      try{ await pool.query('INSERT INTO board_data (id, data_json, revision) VALUES (1, ?, 1)', [JSON.stringify(next)]); ok = true; }catch(e){ continue; }
    }else{
      const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
      ok = r.affectedRows === 1;
    }
    if(ok){
      try{ await projects.writeEvents(pool, role, st.events, Date.now()); }catch(e){ console.error('handoff log failed', e); }
      try{
        const ch = moneyLib.diffMoney(cur.board, next);
        await moneyLib.writeArchive(pool, role, ch.changes);
      }catch(e){ console.error('handoff archive failed', e); }
      const p = next.projects.find(x => x.id === project.id);
      return { projectId: project.id, code: p ? p.code : '' };
    }
  }
  const e = new Error('busy'); e.status = 503; throw e;
}

// Deleting handed-off projects (Owner / Builder, from the Estimator): they move to the board's Trash (kept as a record, with who and when) and every PM view stops seeing them.
// moneyBlock says what real money or history a project holds, so the screen can warn before the Owner confirms.
function moneyBlock(p){
  if(p && p.closed && p.closed.at) return 'it was already closed out';
  const m = (p && p.money) || {};
  if((m.payApps || []).some(a => a && !a.void && (Number(a.amount) > 0 || Number(a.received) > 0))) return 'it has pay apps (billing)';
  if((m.subDeals || []).some(d => d && (Number(d.amount) > 0 || (d.payments || []).length))) return 'it has sub deals or payments';
  return '';
}
// opts.userId (a hybrid Estimator + PM login): projects assigned to a different Project Manager are left alone and returned in `kept`.
async function removeProjects(ids, role, who, opts){
  const want = new Set((ids || []).map(String).filter(Boolean)), removed = [], kept = [];
  const only = opts && opts.userId != null ? Number(opts.userId) : null;
  if(!want.size) return { removed, kept };
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard(); removed.length = 0; kept.length = 0;
    const onBoard = new Set(((cur.board && cur.board.projects) || []).map(p => String(p.id)));
    want.forEach(id => { if(!onBoard.has(id)) removed.push(id); });   // already in the Trash, or long gone: nothing left to delete
    if(!cur.row || ![...want].some(id => onBoard.has(id))) return { removed, kept };
    if(only != null) (cur.board.projects || []).forEach(p => { if(want.has(String(p.id)) && Number(p.pmUserId) !== only){ want.delete(String(p.id)); kept.push({ id: String(p.id), why: p.pmUserId == null ? 'it has no Project Manager yet (the Owner assigns one)' : 'it is assigned to another Project Manager' }); } });
    if(![...want].some(id => onBoard.has(id))) return { removed, kept };
    const next = structuredClone(cur.board);
    next.projects = (next.projects || []).filter(p => !want.has(String(p.id)));
    const n = require('../pm/lib/boardStore').trashProjects(cur.board, next, who, 'Estimator');
    [...want].forEach(id => { if(onBoard.has(id)) removed.push(id); });
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-delete', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return { removed, kept };
  }
  const e = new Error('busy'); e.status = 503; throw e;
}
// The Estimator owns a project's name. Writes { projectId: name } onto the board (no one renames on the PM side).
async function renameProjects(map, role){
  const want = new Map(Object.entries(map || {}).map(([k, v]) => [String(k), String(v == null ? '' : v)]));
  if(!want.size) return 0;
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard(); if(!cur.row) return 0;
    const next = structuredClone(cur.board); let n = 0;
    (next.projects || []).forEach(p => { const nm = want.get(String(p.id)); if(nm !== undefined && nm && p.name !== nm){ p.name = nm; n++; } });
    if(!n) return 0;
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-rename', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return n;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}
// Owner / Builder: bring a deleted project back exactly as it was (money, phases, history). Returns true when it was in the Trash and is on the board again.
async function reviveProject(id, role, who){
  id = String(id || '');
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard();
    const t = (cur.board.deletedProjects || []).find(p => String(p.id) === id);
    if(!cur.row || !t) return false;
    const next = structuredClone(cur.board), back = Object.assign({}, t); ['deletedAt', 'deletedBy', 'deletedVia'].forEach(k => delete back[k]);
    next.deletedProjects = (next.deletedProjects || []).filter(p => String(p.id) !== id);
    next.projects = (next.projects || []).filter(p => String(p.id) !== id).concat([back]);
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-revive', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return true;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}

// Owner / Builder: erase a project that is already in the Trash (never one that is live on the board). A backup of the board is saved first.
async function purgeProject(id, role){
  id = String(id || '');
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard();
    if(!cur.row || !(cur.board.deletedProjects || []).some(p => String(p.id) === id)) return false;
    const next = structuredClone(cur.board); next.deletedProjects = next.deletedProjects.filter(p => String(p.id) !== id);
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-purge', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return true;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}

// Change the board once, safely: mutate(board) edits a copy and returns true if anything changed. Same compare-and-swap + backup as every other server-side board edit.
async function editBoard(mutate, label, role){
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard(); if(!cur.row) return false;
    const next = structuredClone(cur.board);
    if(!mutate(next)) return false;
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, label || 'pre-edit', role || 'system', true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return true;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}
// Owner / Builder: move projects to other Project Managers in one save. map: { projectId: { id, name } }. Returns [{ id, code, name, from, to }] for the ones that changed.
async function reassignProjects(map, role){
  const want = new Map(Object.entries(map || {}).map(([k, v]) => [String(k), v]));
  if(!want.size) return [];
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard(); if(!cur.row) return [];
    const next = structuredClone(cur.board), done = [];
    (next.projects || []).forEach(p => { const t = want.get(String(p.id)); if(!t || Number(p.pmUserId) === Number(t.id)) return;
      done.push({ id: String(p.id), code: p.code || '', name: p.name || '', from: { id: p.pmUserId == null ? null : Number(p.pmUserId), name: p.pmName || '' }, to: { id: Number(t.id), name: t.name } });
      p.pmUserId = Number(t.id); p.pmName = t.name; });
    if(!done.length) return [];
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-reassign', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return done;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}
// Several at once (one backup, one save): erases these projects from the Trash for good. Returns the ids that were in the Trash.
async function purgeProjects(ids, role){
  const want = new Set((ids || []).map(String).filter(Boolean));
  for(let attempt = 0; attempt < 4; attempt++){
    const cur = await readBoard(); if(!cur.row) return [];
    const hit = (cur.board.deletedProjects || []).filter(p => want.has(String(p.id))).map(p => String(p.id)); if(!hit.length) return [];
    const next = structuredClone(cur.board); next.deletedProjects = next.deletedProjects.filter(p => !hit.includes(String(p.id)));
    try{ await require('../pm/lib/boardStore').writeSnapshot(cur.row.data_json, cur.board, 'pre-purge', role, true, 0); }catch(e){ console.error('[handoff] snapshot failed', e.message); }
    next.revision = (Number.isInteger(cur.board.revision) ? cur.board.revision : 0) + 1;
    const [r] = await pool.query('UPDATE board_data SET data_json = ?, revision = revision + 1 WHERE id = 1 AND revision = ?', [JSON.stringify(next), cur.row.revision]);
    if(r.affectedRows === 1) return hit;
  }
  const e = new Error('busy'); e.status = 503; throw e;
}

module.exports = { editBoard, reassignProjects, purgeProjects, renameProjects, purgeProject, reviveProject, removeProjects, moneyBlock, pricing, scopeBreak, contractFrom, projectFrom, withSow, sowFrom, addToBoard, readBoard };
