// Numbers for the Owner / Builder: one row per Estimator (bids) and per Project Manager (projects). Pure functions over rows already read from the database / board.
const makeCalc = require('../pm/lib/calc');
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const inRange = (d, a, b) => !!d && d >= a && d <= b;

// period: { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
function periodFor(kind, todayIso){
  const y = Number(todayIso.slice(0, 4)), m = todayIso.slice(0, 7), mo = Number(todayIso.slice(5, 7));
  if(kind === 'ytd') return { kind, from: y + '-01-01', to: todayIso, label: 'Jan 1 - ' + todayIso };
  if(kind === 'lastyear') return { kind, from: (y - 1) + '-01-01', to: (y - 1) + '-12-31', label: String(y - 1) };
  if(kind === 'all') return { kind, from: '0000-01-01', to: '9999-12-31', label: 'All time' };
  if(kind === 'last'){ const py = mo === 1 ? y - 1 : y, pm = mo === 1 ? 12 : mo - 1, pk = py + '-' + String(pm).padStart(2, '0'); return { kind, from: pk + '-01', to: pk + '-31', label: pk }; }
  return { kind: 'month', from: m + '-01', to: m + '-31', label: m };
}
const addDays = (iso, n) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)).toISOString().slice(0, 10);
// Monthly awarded dollars for the last 12 months (oldest first), per owner id.
function trendFor(rows, todayIso){
  const months = []; let y = +todayIso.slice(0, 4), m = +todayIso.slice(5, 7);
  for(let i = 0; i < 12; i++){ months.unshift(y + '-' + String(m).padStart(2, '0')); m--; if(m === 0){ m = 12; y--; } }
  const by = {};
  for(const b of rows){ if(b.status !== 'Won' || !b.decided_on) continue; const k = String(b.decided_on).slice(0, 7), i = months.indexOf(k); if(i < 0) continue;
    const o = Number(creditOf(b)) || 0; (by[o] = by[o] || months.map(() => 0))[i] += Number(b.amount) || 0; }
  return { months, by };
}
// Future: work out for bid, won but not started (by start date), and what the open bids are likely worth.
// Money credit: follows the bid's owner until the bid is handed off; from hand-off on it stays with the Estimator who handed it off, even if the bid is reassigned later.
const creditOf = b => b.credit_user_id != null ? b.credit_user_id : b.owner_id;
function futureBoard(rows, people, todayIso){
  const d30 = addDays(todayIso, 30), d90 = addDays(todayIso, 90), name = new Map(people.map(p => [Number(p.id), p.name]));
  const by = new Map(), get = id => { const k = Number(id) || 0; if(!by.has(k)) by.set(k, { id: k, name: name.get(k) || (k ? 'Former user' : 'Unassigned'), outAmt: 0, outCount: 0, wonAmt: 0, d30: 0, d90: 0, later: 0, undated: 0, won$: 0, lost$: 0 }); return by.get(k); };
  people.forEach(p => get(p.id));
  const byMonth = {};
  for(const b of rows){
    if(b.status === 'Legacy' || b.status === 'No Bid') continue;
    const o = get(creditOf(b)), a = Number(b.amount) || 0;
    if(b.status === 'Won') o.won$ += a; if(b.status === 'Lost') o.lost$ += a;
    if(b.status === 'Bidding'){ o.outAmt += a; o.outCount++; }
    if(b.status === 'Won'){
      const sd = b.start_date ? String(b.start_date).slice(0, 10) : '';
      if(!sd){ o.undated += a; }
      else if(sd > todayIso){ o.wonAmt += a; if(sd <= d30) o.d30 += a; else if(sd <= d90) o.d90 += a; else o.later += a; const k = sd.slice(0, 7); byMonth[k] = (byMonth[k] || 0) + a; }
    }
  }
  const fin = o => Object.assign({}, o, { expected: (o.won$ + o.lost$) > 0 ? r2(o.outAmt * o.won$ / (o.won$ + o.lost$)) : null, winRate: (o.won$ + o.lost$) > 0 ? Math.round(o.won$ / (o.won$ + o.lost$) * 1000) / 10 : null });
  const list = [...by.values()].filter(o => o.outAmt || o.wonAmt || o.undated || people.some(p => Number(p.id) === o.id)).map(fin).sort((a, b) => b.wonAmt - a.wonAmt);
  const tot = list.reduce((t, o) => { ['outAmt', 'outCount', 'wonAmt', 'd30', 'd90', 'later', 'undated', 'won$', 'lost$'].forEach(k => { t[k] += o[k]; }); return t; }, { outAmt: 0, outCount: 0, wonAmt: 0, d30: 0, d90: 0, later: 0, undated: 0, won$: 0, lost$: 0 });
  const company = fin(Object.assign({ id: 0, name: 'Company' }, tot));
  company.expected = list.reduce((a, o) => a + (o.expected || 0), 0);
  return { rows: list, company, byMonth: Object.keys(byMonth).sort().map(k => ({ month: k, amount: r2(byMonth[k]) })) };
}
// rows: est_bids rows (deleted ones already left out). Legacy bids count in nothing until they are marked Won or Lost, same as the Analytics chart.
function estimatorBoard(rows, people, per){
  const by = new Map();
  const get = id => { const k = id == null ? 0 : Number(id); if(!by.has(k)) by.set(k, { id: k, name: '', bids: 0, bidAmt: 0, won: 0, wonAmt: 0, lost: 0, lostAmt: 0, openCount: 0, openAmt: 0, drafts: 0, draftAmt: 0 }); return by.get(k); };
  people.forEach(p => { get(p.id).name = p.name; });
  for(const b of rows){
    if(b.status === 'Legacy' || b.status === 'No Bid') continue;
    const o = get(creditOf(b)), amt = Number(b.amount) || 0;
    if(!o.name) o.name = (creditOf(b) == null ? 'Unassigned' : 'Former user');
    if(['Bidding', 'Won', 'Lost'].includes(b.status) && inRange(b.bid_submitted, per.from, per.to)){ o.bids++; o.bidAmt += amt; }
    if(b.status === 'Won' && inRange(b.decided_on, per.from, per.to)){ o.won++; o.wonAmt += amt; }
    if(b.status === 'Lost' && inRange(b.decided_on, per.from, per.to)){ o.lost++; o.lostAmt += amt; }
    if(b.status === 'Draft' || b.status === 'Bidding'){ o.openCount++; o.openAmt += amt; }
    if(b.status === 'Draft'){ o.drafts++; o.draftAmt += amt; }
  }
  const fin = o => Object.assign({}, o, { draftAmt: r2(o.draftAmt), bidAmt: r2(o.bidAmt), wonAmt: r2(o.wonAmt), lostAmt: r2(o.lostAmt), openAmt: r2(o.openAmt),
    conversion: (o.wonAmt + o.lostAmt) ? Math.round(o.wonAmt / (o.wonAmt + o.lostAmt) * 1000) / 10 : null, avgBid: o.bids ? r2(o.bidAmt / o.bids) : null });
  const list = [...by.values()].filter(o => o.bids || o.won || o.lost || o.openCount || people.some(p => p.id === o.id)).map(fin).sort((a, b) => b.wonAmt - a.wonAmt || b.bidAmt - a.bidAmt || a.name.localeCompare(b.name));
  const tot = list.reduce((t, o) => { ['bids', 'bidAmt', 'won', 'wonAmt', 'lost', 'lostAmt', 'openCount', 'openAmt', 'drafts', 'draftAmt'].forEach(k => { t[k] += o[k]; }); return t; }, { bids: 0, bidAmt: 0, won: 0, wonAmt: 0, lost: 0, lostAmt: 0, openCount: 0, openAmt: 0, drafts: 0, draftAmt: 0 });
  return { period: per, rows: list, company: fin(Object.assign({ id: 0, name: 'Company' }, tot)) };
}
// board: the PM board document. users: [{id, name}] (Project Managers). Uses the same money math as the PM screens so the numbers agree.
function pmBoard(board, users){
  const calc = makeCalc(board), name = new Map(users.map(u => [Number(u.id), u.name]));
  const by = new Map(), get = id => { const k = id ? Number(id) : 0; if(!by.has(k)) by.set(k, { id: k, name: k ? (name.get(k) || 'Former user') : 'Unassigned', active: 0, contract: 0, billed: 0, committed: 0, margin: 0, coOpenCount: 0, coOpenAmt: 0, projects: [] }); return by.get(k); };
  users.forEach(u => get(u.id));
  for(const p of (board.projects || [])){
    if(!p || p.closed) continue;
    const s = calc.moneySummary(p); if(!s.hasMoney && !(p.money && p.money.contractOriginal)) continue;
    const o = get(p.pmUserId); o.active++; o.contract += s.contract; o.billed += s.billed; o.committed += s.committed; o.margin += s.contract - s.committed;
    const open = ((p.money && p.money.changeOrders) || []).filter(c => c && !c.void && c.status === 'proposed'); o.coOpenCount += open.length; o.coOpenAmt += open.reduce((a, c) => a + (Number(c.amount) || 0), 0);
    o.projects.push({ id: String(p.id), name: p.name || '', contract: r2(s.contract) });
  }
  const fin = o => Object.assign({}, o, { contract: r2(o.contract), billed: r2(o.billed), committed: r2(o.committed), margin: r2(o.margin), coOpenAmt: r2(o.coOpenAmt),
    pctBilled: o.contract > 0 ? Math.round(o.billed / o.contract * 1000) / 10 : null, marginPct: o.contract > 0 ? Math.round(o.margin / o.contract * 1000) / 10 : null });
  const rows = [...by.values()].filter(o => o.active || o.id).map(fin).sort((a, b) => b.contract - a.contract);
  const tot = rows.reduce((t, o) => { ['active', 'contract', 'billed', 'committed', 'margin', 'coOpenCount', 'coOpenAmt'].forEach(k => { t[k] += o[k]; }); return t; }, { active: 0, contract: 0, billed: 0, committed: 0, margin: 0, coOpenCount: 0, coOpenAmt: 0 });
  return { rows, company: fin(Object.assign({ id: 0, name: 'Company', projects: [] }, tot)) };
}
// The Owner Dashboard timeline: money only. 49 months centred on today (2 years back, the current month, 2 years ahead).
// Past: bids submitted, awarded and billed (pay apps sent) by month. Ahead: won work by start month, and what open bids are likely worth by the month they are due.
function timelineBoard(rows, board, todayIso){
  const months = []; let y = +todayIso.slice(0, 4), m = +todayIso.slice(5, 7) - 24;
  while(m < 1){ m += 12; y--; }
  for(let i = 0; i < 49; i++){ months.push(y + '-' + String(m).padStart(2, '0')); m++; if(m === 13){ m = 1; y++; } }
  const cur = todayIso.slice(0, 7), z = () => months.map(() => 0), idx = d => d ? months.indexOf(String(d).slice(0, 7)) : -1;
  const bids = z(), awarded = z(), billed = z(), wonStart = z(), open = z();
  let won$ = 0, lost$ = 0, outAmt = 0, outCount = 0, drafts = 0, undated = 0;
  for(const b of rows){
    if(b.status === 'Legacy' || b.status === 'No Bid') continue;
    const a = Number(b.amount) || 0;
    if(['Bidding', 'Won', 'Lost'].includes(b.status)){ const i = idx(b.bid_submitted); if(i >= 0) bids[i] += a; }
    if(b.status === 'Won'){ won$ += a; const i = idx(b.decided_on); if(i >= 0) awarded[i] += a;
      const sd = b.start_date ? String(b.start_date).slice(0, 10) : ''; if(!sd) undated += a; else { const j = idx(sd); if(sd > todayIso && j >= 0) wonStart[j] += a; } }
    if(b.status === 'Lost') lost$ += a;
    if(b.status === 'Bidding'){ outAmt += a; outCount++; const bd = b.bid_due ? String(b.bid_due).slice(0, 10) : ''; let j = idx(bd); const nx = Math.min(months.length - 1, months.indexOf(cur) + 1); if(j <= months.indexOf(cur) || j >= months.length) j = nx; open[j] += a; }
    if(b.status === 'Draft') drafts++;
  }
  const rate = (won$ + lost$) > 0 ? won$ / (won$ + lost$) : 0, expected = open.map(v => r2(v * rate));
  let toBill = 0;
  for(const p of ((board && board.projects) || [])){
    if(!p || !p.money) continue;
    for(const a of (p.money.payApps || [])){ if(!a || a.void || !a.submitted) continue; const i = idx(a.submitted); if(i >= 0) billed[i] += Number(a.amount) || 0; }
  }
  try{ const c = pmBoard(board || { projects: [] }, []).company; toBill = Math.max(0, c.contract - c.billed); }catch(e){}
  const ci = months.indexOf(cur), pi = ci - 1;
  const fut = months.map((_, i) => i > ci ? r2(wonStart[i]) : null), cut = i => i <= ci;
  return { today: todayIso, months, curIndex: ci,
    past: { bids: bids.map((v, i) => cut(i) ? r2(v) : null), awarded: awarded.map((v, i) => cut(i) ? r2(v) : null), billed: billed.map((v, i) => cut(i) ? r2(v) : null) },
    ahead: { won: fut, expected: expected.map((v, i) => i > ci ? v : null) },
    tiles: { billedLastMonth: r2(billed[pi] || 0), toBill: r2(toBill), wonAhead: r2(wonStart.reduce((a, v, i) => a + (i > ci ? v : 0), 0)), outAmt: r2(outAmt), outCount, drafts, winRate: rate ? Math.round(rate * 1000) / 10 : null, undated: r2(undated) } };
}
module.exports = { timelineBoard, periodFor, estimatorBoard, pmBoard, futureBoard, trendFor };
