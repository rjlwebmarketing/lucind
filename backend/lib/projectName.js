'use strict';
// THE project name. One builder, used by the Estimator, the hand-off and the Fix-names tool, so a project carries the
// same name in every branch:   <Location> #<Store> - <City>, <ST> – Rev <n>
// Nobody types a name; it is made from the project's own fields (Location, Store #, City, State) plus the project code.
const { normState } = require('./states');
const codeText = v => String(v == null ? '' : v).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20);
function compose(loc, store, city, state, code){
  const l = String(loc || '').trim().replace(/\s+/g, ' ');
  if(!l) return '';
  const s = String(store || '').trim().replace(/^#\s*/, '');
  const c = String(city || '').trim(), t0 = String(state || '').trim(), t = normState(t0) || t0;
  const place = [c, t].filter(Boolean).join(', '), k = codeText(code);
  return l + (s ? ' #' + s : '') + (place ? ' - ' + place : '') + (k ? ' \u2013 ' + k : '');
}
// Best guess at the fields from a name typed by hand in the past (for the Fix-names list; a person confirms every one).
function parse(name){
  let n = String(name || '').replace(/\s+/g, ' ').trim(), rev = '';
  let m = /\s*[\u00b7|\u2013\u2014-]\s*LI-\d+\s*$/i.exec(n); if(m) n = n.slice(0, m.index).trim();
  m = /\s*[\u2013\u2014-]\s*Rev\.?\s*([A-Za-z0-9]+)\s*$/i.exec(n); if(m){ rev = m[1]; n = n.slice(0, m.index).trim(); }   // an old hand-typed "– Rev 2" is dropped (the code now does that job)
  let loc = n, store = '', city = '', state = '', rest = '';
  m = /^(.*?)\s*#\s*([A-Za-z0-9][A-Za-z0-9-]*)\s*(.*)$/.exec(n);
  if(m){ loc = m[1].trim(); store = m[2]; rest = m[3]; }
  else if((m = /^(.*?)\s+-\s+(\d[A-Za-z0-9-]*)\s*(.*)$/.exec(n))){ loc = m[1].trim(); store = m[2]; rest = m[3]; }
  rest = rest.replace(/^[\s,\u2013\u2014-]+/, '').trim();
  if(rest){
    const parts = rest.split(/\s*,\s*/);
    if(parts.length >= 2 && normState(parts[parts.length - 1])){ state = normState(parts.pop()); city = parts.join(', '); }
    else { const w = rest.split(' '); const last = w[w.length - 1]; if(w.length > 1 && normState(last) && /^[A-Za-z]{2}$/.test(last)){ state = normState(last); city = w.slice(0, -1).join(' '); } else city = rest; }
  }
  return { locationName: loc, storeNumber: store, city, state };
}
module.exports = { compose, parse, codeText };
