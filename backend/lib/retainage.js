// AR / AP: retainage the GC holds back, tracked from the pay apps through close-out to collection. Pure functions over the PM board, the saved contracts and the AR records.
const makeCalc = require('../pm/lib/calc');
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const DAY = 86400000;
const iso = d => new Date(d).toISOString().slice(0, 10);
const addDays = (s, n) => iso(new Date(s + 'T00:00:00Z').getTime() + n * DAY);
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / DAY);
const GRACE_DAYS = 30;       // retainage is overdue this long after close-out
const FOLLOW_DAYS = 14;      // a follow-up is due this long after the last request

// The rate: the project's own Money screen first, else what the Estimator saved from the contract.
function rateOf(p, contractPct){
  const m = (p && p.money) || {}, own = (m.retention && m.retention.pct !== '' && m.retention.pct != null) ? Number(m.retention.pct) : (p && p.retention && p.retention.pct !== '' && p.retention.pct != null ? Number(p.retention.pct) : NaN);
  if(own > 0 && own <= 100) return own;
  const c = Number(contractPct); return c > 0 && c <= 100 ? c : 0;
}
// One row per project that holds (or held) retainage. items: { projectId: { requests, receipts, notes, lienWaiver, nextFollowUp } } from ar_items.
function projectRows(board, contracts, items, todayIso){
  const calc = makeCalc(board), out = [];
  for(const p of (board.projects || [])){
    if(!p || !p.id) continue;
    const closed = !!(p.closed && p.closed.at), s = calc.moneySummary(p);
    let pct = rateOf(p, contracts[String(p.id)]), held = closed ? Number(s.retHeld) || 0 : r2((Number(s.billed) || 0) * pct / 100);
    if(closed && !held && s.billed && pct) held = r2(s.billed * pct / 100);
    const it = items[String(p.id)] || {};
    const live = l => (l || []).filter(x => x && !x.void);
    const receipts = live(it.receipts), requests = live(it.requests);
    const got = r2(receipts.reduce((a, x) => a + (Number(x.amount) || 0), 0));
    if(!(held > 0.5) && !got && !requests.length) continue;
    const owed = r2(Math.max(0, held - got)), closedOn = closed ? String(p.closed.at).slice(0, 10) : '';
    const lastReq = requests.length ? requests.map(x => x.date).sort().pop() : '';
    const expected = closed ? addDays(closedOn, GRACE_DAYS) : (p.plannedEnd ? addDays(String(p.plannedEnd).slice(0, 10), GRACE_DAYS) : '');
    let stage = 'held';
    if(closed){ stage = owed <= 0.5 ? 'paid' : (requests.length ? 'requested' : 'ready'); }
    const overdue = closed && owed > 0.5 && daysBetween(closedOn, todayIso) > GRACE_DAYS;
    const nextFollow = it.nextFollowUp || (lastReq ? addDays(lastReq, FOLLOW_DAYS) : '');
    const followDue = closed && owed > 0.5 && !!nextFollow && nextFollow <= todayIso;
    out.push({ id: String(p.id), code: p.code || '', name: p.name || '', customer: p.customer || '', pct, held: r2(held), collected: got, owed, closed, closedOn, expected, stage, overdue, followDue, nextFollow,
      lastRequest: lastReq, requests: requests.length, lienWaiver: it.lienWaiver || '', daysSinceClose: closed ? daysBetween(closedOn, todayIso) : null });
  }
  return out.sort((a, b) => (b.overdue - a.overdue) || (b.followDue - a.followDue) || b.owed - a.owed);
}
function overview(rows, todayIso){
  const sum = f => r2(rows.filter(f).reduce((a, r) => a + r.owed, 0));
  const byMonth = {};
  rows.filter(r => r.owed > 0.5 && r.expected).forEach(r => { const k = (r.expected < todayIso ? todayIso : r.expected).slice(0, 7); byMonth[k] = r2((byMonth[k] || 0) + r.owed); });
  const attention = rows.filter(r => r.closed && r.owed > 0.5 && (r.overdue || r.followDue || r.stage === 'ready')).slice(0, 12);
  return { today: todayIso,
    tiles: { held: sum(r => r.stage !== 'paid'), ready: sum(r => r.closed && r.owed > 0.5), active: sum(r => !r.closed), overdue: sum(r => r.overdue), collected: r2(rows.reduce((a, r) => a + r.collected, 0)) },
    byMonth: Object.keys(byMonth).sort().map(k => ({ month: k, amount: byMonth[k] })), attention };
}
// The Owner Dashboard line: retainage still held at each month end (past), and what is still expected to be released (ahead). months: ['YYYY-MM', ...]
// Active jobs: from their pay apps (billed to that date x the rate). Closed jobs: what was held at close-out, from the close month on (their monthly history was archived).
function heldSeries(board, contracts, items, months, todayIso){
  const rows = projectRows(board, contracts, items, todayIso), cur = todayIso.slice(0, 7), out = months.map(() => 0);
  const monthEnd = m => iso(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0));
  const P = new Map((board.projects || []).map(p => [String(p.id), p]));
  rows.forEach(r => {
    const p = P.get(r.id), rec = ((items[r.id] || {}).receipts || []).filter(x => x && !x.void);
    months.forEach((m, i) => {
      const end = monthEnd(m); let held = 0;
      if(m > cur){ const ex = r.closed && r.expected && r.expected < todayIso ? addDays(todayIso, 30) : r.expected; held = (!ex || ex.slice(0, 7) > m) ? r.owed : 0; }     // still owed and not yet due
      else {
        if(r.closed) held = r.closedOn <= end ? r.held : 0;
        else held = ((p && p.money && p.money.payApps) || []).filter(a => a && !a.void && a.submitted && a.submitted <= end).reduce((a, x) => a + (Number(x.amount) || 0), 0) * r.pct / 100;
        held -= rec.filter(x => x.date && x.date <= end).reduce((a, x) => a + (Number(x.amount) || 0), 0);
      }
      out[i] += Math.max(0, held);
    });
  });
  return out.map(r2);
}
module.exports = { rateOf, projectRows, overview, heldSeries, GRACE_DAYS, FOLLOW_DAYS };
