'use strict';
// Estimator AI learning log. Nothing here asks the Estimator for anything: it records (1) the answers given to the AI's questions and (2) how the Estimator
// changed the AI's lines before submitting, then groups repeats into "patterns" that the Builder reviews (Builder > AI Review) and turns into company rules.
const pool = require('../config/db');
const clip = (v, n) => v == null ? '' : String(v).replace(/\u0000/g, '').slice(0, n);
const norm = s => String(s || '').toLowerCase().replace(/[0-9]+/g, ' ').replace(/\bqty\b|\bea\b|\bunits?\b/g, ' ').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const flat = rows => (rows || []).map(r => String(r && r.text || '').trim()).filter(Boolean).join(' | ').toLowerCase().replace(/\s+/g, ' ');

async function bidContext(bidId){ const [b] = await pool.query('SELECT customer, state FROM est_bids WHERE id = ?', [bidId]); return b[0] || {}; }

// answers: [{ q, a, topic, skipped }]
async function recordAnswers(bidId, user, answers){
  const b = await bidContext(bidId), now = Date.now();
  for(const x of (answers || []).slice(0, 5)){
    await pool.query('INSERT INTO est_ai_learn (bid_id, kind, topic, question, answer, skipped, customer, state, user_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [bidId, 'answer', clip(x.topic, 80), clip(x.q, 500), x.skipped ? '' : clip(x.a, 700), x.skipped ? 1 : 0, clip(b.customer, 200), clip(b.state, 10), clip(user && user.name, 120), now]);
  }
}

// What the Estimator changed in the AI's lines by the time the bid is submitted. The draft's own snapshot (doc.aiBase) is compared with the final lines.
function diffEdits(doc){
  const base = Array.isArray(doc && doc.aiBase) ? doc.aiBase : [], lines = Array.isArray(doc && doc.lines) ? doc.lines : [], out = [];
  if(!base.length) return out;
  const byId = new Map(lines.map(l => [l.id, l]));
  for(const bl of base){
    const l = byId.get(bl.id);
    if(!l){ out.push({ type: 'deleted', title: bl.title, before: flat(bl.rows).slice(0, 300), after: '' }); continue; }
    if(norm(l.title) !== norm(bl.title)) out.push({ type: 'retitled', title: bl.title, before: clip(bl.title, 200), after: clip(l.title, 200) });
    if(flat(l.rows) !== flat(bl.rows)) out.push({ type: 'rewritten', title: bl.title, before: flat(bl.rows).slice(0, 300), after: flat(l.rows).slice(0, 300) });
    const a0 = Number(bl.amount) || 0, a1 = Number(l.amount) || 0;
    if(bl.priceBasis && bl.priceBasis !== 'none' && a0 > 0 && Math.abs(a1 - a0) / a0 > 0.005) out.push({ type: 'repriced', title: bl.title, before: String(a0), after: String(a1) });
  }
  const baseIds = new Set(base.map(b => b.id));
  lines.filter(l => l.source !== 'ai' && !baseIds.has(l.id) && String(l.title || '').trim()).forEach(l => out.push({ type: 'added', title: l.title, before: '', after: flat(l.rows).slice(0, 300) }));
  return out.slice(0, 40);
}
async function captureEdits(bidId, user){
  const [e] = await pool.query('SELECT doc FROM est_estimates WHERE bid_id = ?', [bidId]); if(!e.length) return 0;
  let doc; try{ doc = JSON.parse(e[0].doc); }catch(x){ return 0; }
  const edits = diffEdits(doc), b = await bidContext(bidId), now = Date.now();
  await pool.query("DELETE FROM est_ai_learn WHERE bid_id = ? AND kind = 'edit'", [bidId]);   // submitting again replaces the earlier snapshot of this bid
  for(const x of edits) await pool.query('INSERT INTO est_ai_learn (bid_id, kind, edit_type, line_title, question, answer, customer, state, user_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [bidId, 'edit', x.type, clip(x.title, 300), clip(x.before, 600), clip(x.after, 600), clip(b.customer, 200), clip(b.state, 10), clip(user && user.name, 120), now]);
  return edits.length;
}

// Group the log into patterns the Builder can act on. dismissed = keys the Builder marked "not a rule".
function buildPatterns(rows, dismissed){
  const dis = new Set(dismissed || []), map = new Map();
  const add = (key, init, row) => { let p = map.get(key); if(!p){ p = Object.assign({ key, count: 0, asked: 0, bids: new Set(), customers: new Set(), tally: {}, samples: [], last: 0 }, init); map.set(key, p); } p.asked++; p.bids.add(row.bid_id); if(row.customer) p.customers.add(row.customer); p.last = Math.max(p.last, Number(row.created_at) || 0); return p; };
  for(const r of rows){
    if(r.kind === 'answer'){
      const k = 'a:' + (norm(r.topic) || norm(r.question)); if(k === 'a:') continue;
      const p = add(k, { kind: 'answer', topic: r.topic || '', question: r.question }, r); p.question = r.question; if(r.topic) p.topic = r.topic;
      if(!Number(r.skipped)){ p.count++; const a = String(r.answer || '').trim(); if(a){ const t = a.toLowerCase(); (p.tally[t] = p.tally[t] || { text: a, n: 0 }).n++; } if(p.samples.length < 6) p.samples.push({ bid: Number(r.bid_id), customer: r.customer || '', answer: a }); }
    }else if(r.kind === 'edit'){
      const k = 'e:' + r.edit_type + ':' + norm(r.line_title); if(k.endsWith(':')) continue;
      const p = add(k, { kind: 'edit', editType: r.edit_type, title: r.line_title }, r); p.count++; if(p.samples.length < 6) p.samples.push({ bid: Number(r.bid_id), customer: r.customer || '', before: r.question || '', after: r.answer || '' });
    }
  }
  return [...map.values()].filter(p => !dis.has(p.key)).map(p => ({ key: p.key, kind: p.kind, topic: p.topic, question: p.question, editType: p.editType, title: p.title, count: p.count, asked: p.asked, bids: p.bids.size, customers: [...p.customers], answers: Object.values(p.tally).sort((a, b) => b.n - a.n).slice(0, 5), samples: p.samples, last: p.last }))
    .filter(p => p.count > 0).sort((a, b) => (b.count - a.count) || (b.last - a.last));
}
module.exports = { recordAnswers, captureEdits, diffEdits, buildPatterns, norm };
