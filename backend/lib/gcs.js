// The Estimator's CRM: the general contractors (GCs) Lucas bids to. One row per GC; a bid belongs to a GC when its customer
// name matches the GC's name or one of its "also called" names. Nothing here is ever deleted (a GC is turned off instead).
const pool = require('../config/db');

const NOISE = new Set(['llc', 'inc', 'co', 'corp', 'corporation', 'company', 'the', 'ltd', 'lp', 'llp', 'and', 'of']);
function norm(s){
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w && !NOISE.has(w)).join(' ');
}
const names = g => [g.name].concat(String(g.aka || '').split(/[\n;,]+/)).map(norm).filter(Boolean);

function shape(r){
  return { id: Number(r.id), name: r.name, aka: r.aka || '', contact: r.contact || '', phone: r.phone || '', email: r.email || '', address: r.address || '', city: r.city || '', state: r.state || '', zip: r.zip || '',
    notes: r.notes || '', active: !!Number(r.active), updatedAt: Number(r.updated_at) || 0 };
}
// the lines that print under "Prepared For" on an estimate
function printLines(g){
  const cs = [g.city, [g.state, g.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [g.address, cs, g.phone].map(x => String(x || '').trim()).filter(Boolean);
}
async function list(activeOnly){
  const [rows] = await pool.query('SELECT * FROM est_gcs' + (activeOnly ? ' WHERE active = 1' : '') + ' ORDER BY active DESC, name');
  return rows.map(shape);
}
// Finds the GC a customer name belongs to: same name once punctuation and "LLC / Inc / The" are ignored, or one name inside the other (whole words, 2+ words or 6+ letters).
function match(gcs, customer){
  const c = norm(customer); if(!c) return null;
  let best = null;
  for(const g of gcs){
    if(!g.active) continue;
    for(const n of names(g)){
      if(n === c) return g;
      const within = (a, b) => (' ' + a + ' ').includes(' ' + b + ' ') && (b.includes(' ') || b.length >= 6);
      if(within(c, n) || within(n, c)) best = best || g;
    }
  }
  return best;
}
// text for the AI's draft prompt
function promptBlock(gcs){
  const act = gcs.filter(g => g.active).slice(0, 150);
  if(!act.length) return '';
  return '\n\nLUCAS GC LIST (the general contractors Lucas already knows; when the customer on the documents is one of these, use this exact name as the customer and take its address and phone from here):\n' +
    act.map(g => '- ' + g.name + (g.aka ? ' (also written: ' + g.aka.replace(/\s*[\n;]+\s*/g, ', ') + ')' : '') + (printLines(g).length ? ' | ' + printLines(g).join(' / ') : '')).join('\n');
}
module.exports = { norm, shape, printLines, list, match, promptBlock };
