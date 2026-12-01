'use strict';
// US states: one place that turns whatever was typed ("Tennessee", "tenn.", "tn ") into the two-letter code, so state totals never split in two.
const NAMES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', PR: 'Puerto Rico' };
const BY_NAME = {}; Object.keys(NAMES).forEach(k => { BY_NAME[NAMES[k].toLowerCase()] = k; });
// common short spellings people type
const ALIAS = { 'tenn': 'TN', 'penn': 'PA', 'penna': 'PA', 'miss': 'MS', 'mass': 'MA', 'calif': 'CA', 'fla': 'FL', 'ala': 'AL', 'ariz': 'AZ', 'ark': 'AR', 'colo': 'CO', 'conn': 'CT', 'ill': 'IL', 'ind': 'IN', 'kan': 'KS', 'kans': 'KS', 'mich': 'MI', 'minn': 'MN', 'neb': 'NE', 'nebr': 'NE', 'nev': 'NV', 'okla': 'OK', 'ore': 'OR', 'oreg': 'OR', 'tex': 'TX', 'wash': 'WA', 'wis': 'WI', 'wisc': 'WI', 'wyo': 'WY', 'd.c': 'DC', 'washington dc': 'DC', 'washington d.c': 'DC' };
// Returns the code, or null when the text is not recognisably a state (the caller keeps what was typed in that case).
function normState(v){
  if(v == null) return null;
  const raw = String(v).trim(); if(!raw) return null;
  const up = raw.replace(/[.\s]+$/g, '').toUpperCase();
  if(NAMES[up]) return up;
  const low = raw.toLowerCase().replace(/[.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if(BY_NAME[low]) return BY_NAME[low];
  const a = ALIAS[low] || ALIAS[low.replace(/\s/g, '')]; if(a) return a;
  return null;
}
module.exports = { normState, NAMES, stateName: c => NAMES[c] || c };
