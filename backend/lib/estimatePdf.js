// Makes the printable estimate (one split piece) as a real PDF on the server, so Split Export can file each piece in Media & Documents.
// Same content as the print preview in the browser: header, prepared for, lines and rows, totals, notes, standard terms.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const fs = require('fs'), path = require('path');
const TERMS = require('../data/estimate-terms.json');
let LOGO = null; try{ LOGO = fs.readFileSync(path.join(__dirname, '..', 'data', 'lucas-logo.png')); }catch(e){}
const W = 612, H = 792, M = 46, BW = W - M * 2, INK = rgb(0.1, 0.1, 0.12), DIM = rgb(0.4, 0.4, 0.45), RULE = rgb(0.75, 0.75, 0.8), BLUE = rgb(0.004, 0.235, 0.682), SHADE = rgb(0.93, 0.94, 0.97);
const str = v => (v == null ? '' : String(v));
const clean = v => str(v).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/•/g, '*').replace(/→/g, '->').replace(/[\r\t]+/g, ' ').replace(/[^\n\x20-\x7E -ÿ]/g, '?');
const usd = n => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = v => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v || ''); return m ? m[2] + '/' + m[3] + '/' + m[1] : str(v); };

async function render(piece){
  const doc = await PDFDocument.create(), reg = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page, y; const pages = [];
  const add = () => { page = doc.addPage([W, H]); pages.push(page); y = H - M; };
  const wrap = (t, f, size, w) => { const out = []; for(const para of clean(t).split('\n')){ let line = ''; for(const word of para.split(' ')){ const tryL = line ? line + ' ' + word : word; if(f.widthOfTextAtSize(tryL, size) > w && line){ out.push(line); line = word; } else line = tryL; } out.push(line); } return out; };
  const need = h => { if(y - h < M + 24) add(); };
  const text = (t, o = {}) => { const f = o.bold ? bold : reg, size = o.size || 10, x = o.x == null ? M : o.x, w = o.w || BW; for(const ln of wrap(t, f, size, w)){ need(size + 3); page.drawText(ln, { x, y: y - size, size, font: f, color: o.color || INK }); y -= size + (o.gap == null ? 3 : o.gap); } };
  const pair = (l, r, o = {}) => { const f = o.bold ? bold : reg, size = o.size || 10; need(size + 5); page.drawText(clean(l).slice(0, 90), { x: o.x == null ? M : o.x, y: y - size, size, font: f, color: o.color || INK }); const rt = clean(r); page.drawText(rt, { x: (o.right == null ? W - M : o.right) - f.widthOfTextAtSize(rt, size), y: y - size, size, font: f, color: o.color || INK }); y -= size + 5; };
  const rule = (c = RULE) => { page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.7, color: c }); y -= 6; };
  add();
  const ctr = (t, f, size, c) => page.drawText(t, { x: (W - f.widthOfTextAtSize(t, size)) / 2, y: y - size, size, font: f, color: c });
  ctr('ESTIMATE', reg, 16, rgb(0.7, 0.7, 0.7)); y -= 26;
  let logoOk = false; if(LOGO){ try{ const im = await doc.embedPng(LOGO), sc = 52 / im.height; page.drawImage(im, { x: M, y: y - 52, width: im.width * sc, height: 52 }); logoOk = true; const lx = M + im.width * sc + 6; page.drawText('LUCAS', { x: lx, y: y - 26, size: 22, font: reg, color: INK }); page.drawText('INDUSTRIAL', { x: lx, y: y - 42, size: 11, font: bold, color: INK }); }catch(e){ logoOk = false; } }
  if(!logoOk){ page.drawText('LUCAS', { x: M, y: y - 20, size: 22, font: reg, color: INK }); page.drawText('INDUSTRIAL', { x: M, y: y - 36, size: 11, font: bold, color: INK }); }
  const pf = piece.preparedFor || {}, pfl = [pf.name].concat(pf.lines || []).filter(Boolean).map(clean);
  page.drawText('Prepared For', { x: W - M - bold.widthOfTextAtSize('Prepared For', 10), y: y - 10, size: 10, font: bold, color: INK });
  pfl.slice(0, 6).forEach((l, i) => page.drawText(l.slice(0, 60), { x: W - M - reg.widthOfTextAtSize(l.slice(0, 60), 10), y: y - 24 - i * 12, size: 10, font: reg, color: INK }));
  y -= Math.max(50, 28 + Math.min(pfl.length, 6) * 12);
  const top = y; ['Lucas Industrial, LLC', '1303 West College Street, Building D', 'Murfreesboro, TN 37129', 'Phone: (615) 209-0188', 'Email: Service@LucasIndustrial.us', 'Web: www.LucasIndustrial.us'].forEach((l, i) => page.drawText(l, { x: M, y: top - 10 - i * 12, size: 9.5, font: i ? reg : bold, color: INK }));
  [['Estimate #', piece.number || 'DRAFT'], ['Date', day(piece.date)], ['Business / Tax #', '84-5183107']].forEach(([k, v], i) => { page.drawText(k, { x: 360, y: top - 10 - i * 14, size: 9.5, font: reg, color: DIM }); const vv = clean(v); page.drawText(vv, { x: W - M - bold.widthOfTextAtSize(vv, 9.5), y: top - 10 - i * 14, size: 9.5, font: bold, color: INK }); });
  y = top - 84; text('Description', { bold: true, gap: 2 }); rule(); y -= 2;
  const multi = (piece.groups || []).length > 1, gen = piece.general && (piece.general.lines || []).length ? piece.general : null, banner = multi || !!gen;
  const band = t => { need(26); page.drawRectangle({ x: M, y: y - 16, width: BW, height: 16, color: SHADE }); page.drawText(clean(t).slice(0, 80), { x: M + 6, y: y - 12, size: 10, font: bold, color: BLUE }); y -= 24; };
  const putLines = ls => { for(const l of ls || []){
    const rows = (l.rows || []).filter(r => !(r.catalogId && Number(r.qty) === 0)); need(30);
    const tl = wrap(l.title, bold, 10, BW - 90); tl.forEach((t, i) => { need(13); page.drawText(t, { x: M, y: y - 10, size: 10, font: bold, color: INK }); if(i === 0){ const a = usd(l.amount); page.drawText(a, { x: W - M - bold.widthOfTextAtSize(a, 10), y: y - 10, size: 10, font: bold, color: INK }); } y -= 13; });
    rows.forEach(r => text(r.text, { x: M + 12, w: BW - 12, size: 9.5, bold: !!r.head, gap: 2 })); y -= 8;
  } };
  if(gen){ band('General'); putLines(gen.lines); }   // General is its own block, on the master and on every split
  for(const g of piece.groups || []){
    if(banner) band(g.scope);
    putLines(g.lines);
    if(multi){ need(52); pair(clean(g.scope) + ' subtotal', usd(g.sub), { bold: true, x: W - M - 250 }); pair('State & Local Tax', usd(g.tax), { x: W - M - 250 }); pair(clean(g.scope) + ' total', usd(g.total), { bold: true, x: W - M - 250 }); y -= 6; }
  }
  need(70); y -= 6; const tx = W - M - 250; page.drawLine({ start: { x: tx, y }, end: { x: W - M, y }, thickness: 0.7, color: RULE }); y -= 4;
  pair('Subtotal', usd(piece.sub), { x: tx }); pair('State & Local Tax', usd(piece.tax), { x: tx }); page.drawLine({ start: { x: tx, y: y + 1 }, end: { x: W - M, y: y + 1 }, thickness: 1.5, color: INK }); y -= 3; pair('Total', usd(piece.total), { x: tx, bold: true, size: 12 });
  const notes = (piece.notes || []).filter(x => str(x).trim()); if(notes.length){ const nh = 24 + notes.reduce((t, n) => t + wrap(n, reg, 9.5, BW).length * 14.5, 0); y -= 10; need(nh); text('Notes:', { bold: true, gap: 2 }); notes.forEach(n => text(n, { size: 9.5, gap: 2 })); }   // the notes stay together on one page, never a stray last line
  if(y < H * 0.45) add(); else y -= 22; text('IMPORTANT TERMS AND CONDITIONS - PLEASE READ!', { bold: true, size: 10.5, gap: 6 }); TERMS.forEach(t => { text(t, { size: 8.5, gap: 1.5 }); y -= 5; });
  need(20); y -= 6; text('Lucas Industrial, LLC  -  (615) 209-0188  -  Service@LucasIndustrial.us', { size: 9, color: DIM });
  pages.forEach((p, i) => { const t = 'Page ' + (i + 1) + ' of ' + pages.length; p.drawText(t, { x: (W - reg.widthOfTextAtSize(t, 8)) / 2, y: 22, size: 8, font: reg, color: DIM }); });
  doc.setTitle(clean('Estimate ' + (piece.number || '') + (piece.label ? ' - ' + piece.label : ''))); doc.setProducer('Lucas Go');
  return Buffer.from(await doc.save());
}
module.exports = { render };
