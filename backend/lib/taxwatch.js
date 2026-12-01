'use strict';
// Tax Watch: Lucas may not charge sales tax on an estimate while the work it has contracted (status Won) in that state, in that calendar year, is under the threshold.
// The year and the order come from each bid's START DATE; a Won bid with no start date is not counted (listed apart). Once the running total including a bid reaches the threshold, tax applies to that WHOLE bid.
const { normState, stateName } = require('./states');
const THRESHOLD = 100000;
const THRESHOLDS = {};                       // per-state overrides, e.g. { XX: 50000 }, for the day a state differs
const thr = st => THRESHOLDS[st] || THRESHOLD;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const yearOf = d => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d).slice(0, 4) : null);
const before = (a, b) => a.start_date < b.start_date || (a.start_date === b.start_date && Number(a.id) < Number(b.id));   // a starts before b (ties: the older bid first)

// bids: [{ id, name, state, status, start_date, value, source, archived }]  (value = the work, before tax)
function compute(bids, nowYear){
  const rows = bids.map(b => Object.assign({}, b, { st: normState(b.state) || (String(b.state || '').trim().toUpperCase() || null), value: r2(b.value), yr: yearOf(b.start_date) }));
  const won = rows.filter(b => b.status === 'Won' && b.st);
  const byBid = {}, states = {};
  const stateOf = st => states[st] || (states[st] = { state: st, name: stateName(st), threshold: thr(st), years: {}, pipeline: { Won: 0, Bidding: 0, Draft: 0, Lost: 0, 'No Bid': 0, total: 0, count: 0 }, undated: [] });
  rows.forEach(b => { if(!b.st) return; const S = stateOf(b.st); S.pipeline[b.status] = r2((S.pipeline[b.status] || 0) + b.value); S.pipeline.total = r2(S.pipeline.total + b.value); S.pipeline.count++; });
  // contracted work per state and year, in start-date order with a running total
  won.forEach(b => { if(!b.yr){ stateOf(b.st).undated.push({ id: b.id, name: b.name, value: b.value, source: b.source }); } });
  const groups = {}; won.filter(b => b.yr).forEach(b => { (groups[b.st + '|' + b.yr] = groups[b.st + '|' + b.yr] || []).push(b); });
  Object.keys(groups).forEach(k => {
    const [st, yr] = k.split('|'), list = groups[k].sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : Number(a.id) - Number(b.id))); let run = 0, crossed = false;
    const projects = list.map(b => { const prior = run; run = r2(run + b.value); const applies = run >= thr(st), crosses = applies && !crossed; if(applies) crossed = true;
      byBid[b.id] = { state: st, year: yr, before: prior, withThis: run, applies, crosses }; return { id: b.id, name: b.name, start: b.start_date, value: b.value, source: b.source, running: run, applies, crosses, archived: !!b.archived }; });
    stateOf(st).years[yr] = { year: yr, contracted: run, count: list.length, over: run >= thr(st), projects };
  });
  // every bid that is NOT Won: what the picture would be if it were won, on its start date
  rows.filter(b => b.status !== 'Won' && b.st).forEach(b => {
    if(!b.yr){ byBid[b.id] = { state: b.st, year: null, undated: true, before: null, withThis: null, applies: null }; return; }
    const prior = r2(won.filter(w => w.yr === b.yr && w.st === b.st && w.start_date <= b.start_date).reduce((a, w) => a + w.value, 0)), w = r2(prior + b.value);
    byBid[b.id] = { state: b.st, year: b.yr, before: prior, withThis: w, applies: w >= thr(b.st), crosses: w >= thr(b.st) && prior < thr(b.st) };
  });
  rows.filter(b => b.status === 'Won' && !b.st).forEach(b => { byBid[b.id] = { state: null, year: b.yr, before: null, withThis: null, applies: null }; });
  rows.filter(b => !b.st && !byBid[b.id]).forEach(b => { byBid[b.id] = { state: null, year: b.yr, before: null, withThis: null, applies: null }; });
  rows.filter(b => b.status === 'Won' && b.st && !b.yr).forEach(b => { byBid[b.id] = { state: b.st, year: null, undated: true, before: null, withThis: null, applies: null }; });
  const list = Object.values(states).map(S => Object.assign(S, { years: Object.values(S.years).sort((a, b) => (a.year < b.year ? 1 : -1)) })).sort((a, b) => a.name.localeCompare(b.name));
  return { threshold: THRESHOLD, thresholds: THRESHOLDS, nowYear, states: list, byBid };
}
module.exports = { compute, THRESHOLD, yearOf };
