// Numbers for the Owner / Builder: one row per Estimator (bids) and per Project Manager (projects). Pure functions over rows already read from the database / board.
const makeCalc = require('../pm/lib/calc');
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const inRange = (d, a, b) => !!d && d >= a && d <= b;

// period: { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
function periodFor(kind, todayIso){
  const y = todayIso.slice(0, 4), m = todayIso.slice(0, 7);
  if(kind === 'ytd') return { kind: 'ytd', from: y + '-01-01', to: todayIso, label: 'Jan 1 - ' + todayIso };
  return { kind: 'month', from: m + '-01', to: m + '-31', label: m };
}
// rows: est_bids rows (deleted ones already left out). Legacy bids count in nothing until they are marked Won or Lost, same as the Analytics chart.
function estimatorBoard(rows, people, per){
  const by = new Map();
  const get = id => { const k = id == null ? 0 : Number(id); if(!by.has(k)) by.set(k, { id: k, name: '', bids: 0, bidAmt: 0, won: 0, wonAmt: 0, lost: 0, lostAmt: 0, openCount: 0, openAmt: 0 }); return by.get(k); };
  people.forEach(p => { get(p.id).name = p.name; });
  for(const b of rows){
    if(b.status === 'Legacy' || b.status === 'No Bid') continue;
    const o = get(b.owner_id), amt = Number(b.amount) || 0;
    if(!o.name) o.name = b.owner_name || (b.owner_id == null ? 'Unassigned' : 'Former user');
    if(['Bidding', 'Won', 'Lost'].includes(b.status) && inRange(b.bid_submitted, per.from, per.to)){ o.bids++; o.bidAmt += amt; }
    if(b.status === 'Won' && inRange(b.decided_on, per.from, per.to)){ o.won++; o.wonAmt += amt; }
    if(b.status === 'Lost' && inRange(b.decided_on, per.from, per.to)){ o.lost++; o.lostAmt += amt; }
    if(b.status === 'Draft' || b.status === 'Bidding'){ o.openCount++; o.openAmt += amt; }
  }
  const fin = o => Object.assign({}, o, { bidAmt: r2(o.bidAmt), wonAmt: r2(o.wonAmt), lostAmt: r2(o.lostAmt), openAmt: r2(o.openAmt),
    conversion: (o.wonAmt + o.lostAmt) ? Math.round(o.wonAmt / (o.wonAmt + o.lostAmt) * 1000) / 10 : null, avgBid: o.bids ? r2(o.bidAmt / o.bids) : null });
  const list = [...by.values()].filter(o => o.bids || o.won || o.lost || o.openCount || people.some(p => p.id === o.id)).map(fin).sort((a, b) => b.wonAmt - a.wonAmt || b.bidAmt - a.bidAmt || a.name.localeCompare(b.name));
  const tot = list.reduce((t, o) => { ['bids', 'bidAmt', 'won', 'wonAmt', 'lost', 'lostAmt', 'openCount', 'openAmt'].forEach(k => { t[k] += o[k]; }); return t; }, { bids: 0, bidAmt: 0, won: 0, wonAmt: 0, lost: 0, lostAmt: 0, openCount: 0, openAmt: 0 });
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
module.exports = { periodFor, estimatorBoard, pmBoard };
