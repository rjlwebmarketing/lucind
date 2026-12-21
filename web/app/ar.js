/* AR / AP: collecting the retainage the GC holds back. Loaded by estimator.html and used only when the page is opened with ?ar=1
   (Owner, Builder and the AR / AP role). Uses the page's own helpers: $, esc, money, moneyShort, fmtDate, iso, TOKEN, GO_CONFIG, VIEW, render. */
let AR_SEL = '', AR_FILTER = 'all', AR_CAL = '', AR_ROWS = [];
function arInit(){
  Object.assign(ICON, {
    ardash: '<path d="M3 12l9-9 9 9"/><path d="M5 10v10h14V10"/>',
    arret: '<path d="M12 3v18"/><path d="M17 7H9.5a3 3 0 0 0 0 6h5a3 3 0 0 1 0 6H6"/>',
    arcal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    artasks: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
    arcrm: '<circle cx="9" cy="8" r="3"/><path d="M3 20c.8-3 3-4.5 6-4.5s5.2 1.5 6 4.5"/><path d="M16 11h5M16 15h5"/>'
  });
}
async function arApi(method, path, body){
  const r = await fetch(GO_CONFIG.API + '/api/ar' + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if(!r.ok) throw Object.assign(new Error(j.error === 'bad_amount' ? 'Enter an amount greater than zero.' : j.error === 'forbidden' ? 'You do not have access to AR / AP.' : (j.error || 'Something went wrong')), j);
  return j;
}
const arCanWrite = () => !!(PERMS && PERMS['ar.main'] === 'write');
const ARSTAGE = { held: ['Held · job active', ''], ready: ['Ready to collect', 'a'], requested: ['Requested', 'b'], paid: ['Paid', 'g'] };
const arTag = r => r.overdue ? '<span class="artag r">Overdue ' + (r.daysSinceClose - 30) + ' d</span>' : r.followDue ? '<span class="artag a">Follow up due</span>' : `<span class="artag ${ARSTAGE[r.stage][1]}">${ARSTAGE[r.stage][0]}</span>`;
const arCss = `<style>.artag{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 9px;font-size:11.5px;color:var(--text-dim);white-space:nowrap}.artag.g{color:#1a7f4b;border-color:#1a7f4b}.artag.a{color:#a15c00;border-color:#a15c00}.artag.r{color:#b00020;border-color:#b00020}.artag.b{color:#2a5db0;border-color:#2a5db0}
.artoast{position:sticky;top:8px;z-index:3;background:#13302f;color:#fff;border-radius:10px;padding:10px 14px;margin-bottom:14px;display:flex;gap:12px;align-items:center;font-size:13px;flex-wrap:wrap}.artoast .sp{flex:1}
.arcal{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.arcal>div{min-height:78px;border:1px solid var(--line);border-radius:8px;padding:4px 6px;font-size:11.5px;background:var(--bg)}.arcal .h{min-height:0;border:0;background:none;font-weight:700;color:var(--text-dim)}.arcal .t{box-shadow:inset 0 0 0 2px #2a78d6}.arcal i{display:block;font-style:normal;border-radius:5px;padding:1px 5px;margin-top:3px;background:#fff1d6;color:#7a4a00;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.arcal i.g{background:#e3f5ea;color:#165a35}.arcal i.b{background:#e6eefb;color:#12285c}.arcal i.r{background:#fde4e4;color:#8b1a1a}
.arfld{display:grid;grid-template-columns:130px 1fr;gap:6px 12px;align-items:center;font-size:13px;margin:6px 0}.arlog{font-size:12.5px;border-top:1px solid var(--line);padding:6px 0;display:flex;gap:10px;align-items:baseline}.arlog.v{text-decoration:line-through;color:var(--text-dim)}</style>`;
const arTiles = a => `<div class="an-tiles">${a.map(([b, l]) => `<div class="an-tile"><b>${b}</b><span>${l}</span></div>`).join('')}</div>`;
const arDate = d => d ? fmtDate(d) : '—';

// ---------- Dashboard ----------
async function arDash(el){
  el.innerHTML = arCss + '<div class="page-head"><div><h2>Dashboard</h2></div></div><div id="arBody"><div class="hint">Loading…</div></div>';
  let o; try{ o = await arApi('GET', '/overview'); }catch(e){ $('#arBody').innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
  if(VIEW !== 'ardash' || !$('#arBody')) return; AR_ROWS = o.rows;
  const t = o.tiles, mx = Math.max(1, ...o.byMonth.map(m => m.amount)), first = o.attention[0];
  const toast = first ? `<div class="artoast" id="arToast"><b>Reminder</b><span>${esc(first.name)}: ${money(first.owed)} retainage ${first.overdue ? 'is overdue' : first.followDue ? 'is due for a follow-up' : 'is ready to collect'}${first.lastRequest ? ' (last request ' + arDate(first.lastRequest) + ')' : ''}.</span>${o.attention.length > 1 ? '<span class="hint" style="color:#cde">+ ' + (o.attention.length - 1) + ' more below</span>' : ''}<span class="sp"></span><button class="btn small" id="arToastOpen" type="button">Open</button><button class="btn small" id="arToastX" type="button">Dismiss</button></div>` : '';
  $('#arBody').innerHTML = toast + arTiles([[moneyShort(t.held), 'Retainage held across all projects'], [moneyShort(t.ready), 'Ready to collect (project closed)'], [moneyShort(t.active), 'Still held on active jobs'], [moneyShort(t.overdue), 'Overdue to collect (30+ days after close)']]) + `
    <div class="panel" style="margin-bottom:16px"><div class="panel-head"><h3>Retainage: what is coming</h3><span class="hint" style="margin:0 0 0 auto">By expected release month (30 days after close-out)</span></div><div class="panel-body">
      ${o.byMonth.length ? `<div style="display:flex;align-items:flex-end;gap:6px;height:110px">${o.byMonth.map(m => `<div title="${esc(anMonthLong(m.month))}: ${money(m.amount)}" style="flex:1;background:#2a5db0;border-radius:4px 4px 0 0;height:${Math.max(3, Math.round(m.amount / mx * 100))}%"></div>`).join('')}</div><div style="display:flex;gap:6px" class="hint">${o.byMonth.map(m => `<span style="flex:1;text-align:center">${esc(anMonthLong(m.month).split(' ')[0].slice(0, 3))}</span>`).join('')}</div>` : '<div class="hint">Nothing is waiting on a release yet.</div>'}
    </div></div>
    <div class="panel"><div class="panel-head"><h3>Needs attention</h3></div><div class="panel-body">${o.attention.length ? `<table class="an-tbl"><thead><tr><th style="text-align:left">Project</th><th style="text-align:left">Customer / GC</th><th>Owed</th><th style="text-align:left">Status</th></tr></thead><tbody>${o.attention.map(r => `<tr class="selrow" data-pid="${esc(r.id)}"><td style="text-align:left">${esc((r.code ? r.code + ' ' : '') + r.name)}</td><td style="text-align:left">${esc(r.customer)}</td><td>${money(r.owed)}</td><td style="text-align:left">${arTag(r)}</td></tr>`).join('')}</tbody></table>` : '<div class="hint">Nothing needs attention today.</div>'}</div></div>`;
  const go = id => { AR_SEL = id; VIEW = 'arret'; render(); };
  document.querySelectorAll('#arBody .selrow').forEach(r => r.onclick = () => go(r.dataset.pid));
  const tb = $('#arToastOpen'); if(tb) tb.onclick = () => go(first.id); const tx = $('#arToastX'); if(tx) tx.onclick = () => { $('#arToast').style.display = 'none'; };
}

// ---------- Retainage ----------
const ARF = { all: ['All', () => true], ready: ['Ready to collect', r => r.stage === 'ready'], requested: ['Requested', r => r.stage === 'requested'], overdue: ['Overdue', r => r.overdue], held: ['Held on active jobs', r => r.stage === 'held'], paid: ['Paid', r => r.stage === 'paid'] };
async function arRet(el){
  el.innerHTML = arCss + `<div class="page-head"><div><h2>Retainage</h2></div><div style="margin-left:auto"><select id="arF" aria-label="Show">${Object.entries(ARF).map(([k, v]) => `<option value="${k}" ${AR_FILTER === k ? 'selected' : ''}>${v[0]}</option>`).join('')}</select></div></div><div class="panel" style="margin-bottom:16px"><div class="panel-body" id="arList"><div class="hint">Loading…</div></div></div><div id="arDetail"></div>`;
  $('#arF').onchange = e => { AR_FILTER = e.target.value; arList(); };
  try{ AR_ROWS = (await arApi('GET', '/overview')).rows; }catch(e){ $('#arList').innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
  if(VIEW !== 'arret') return; arList(); if(AR_SEL) arDetail(AR_SEL);
}
function arList(){
  const box = $('#arList'); if(!box) return; const rows = AR_ROWS.filter(ARF[AR_FILTER][1]);
  box.innerHTML = rows.length ? `<table class="an-tbl"><thead><tr><th style="text-align:left">Project</th><th style="text-align:left">Customer / GC</th><th>Rate</th><th>Held</th><th>Collected</th><th>Owed</th><th style="text-align:left">Stage</th></tr></thead><tbody>${rows.map(r => `<tr class="selrow${AR_SEL === r.id ? ' sel' : ''}" data-pid="${esc(r.id)}" tabindex="0"><td style="text-align:left">${esc((r.code ? r.code + ' ' : '') + r.name)}</td><td style="text-align:left">${esc(r.customer)}</td><td>${r.pct}%</td><td>${money(r.held)}</td><td>${money(r.collected)}</td><td><b>${money(r.owed)}</b></td><td style="text-align:left">${arTag(r)}</td></tr>`).join('')}</tbody></table>
    <div class="hint" style="font-size:11.5px;margin-top:8px">A project shows here once it has billed with a retention % set (the Estimator saves it from the GC contract; it also appears on the PM's Money screen). Click a row to work it.</div>` : '<div class="hint">No projects match. Retainage appears once a project has a retention % and has billed.</div>';
  box.querySelectorAll('.selrow').forEach(r => { const open = () => { AR_SEL = r.dataset.pid; arList(); arDetail(AR_SEL); }; r.onclick = open; r.onkeydown = e => { if(e.key === 'Enter'){ e.preventDefault(); open(); } }; });
}
async function arDetail(id){
  const box = $('#arDetail'); if(!box) return; box.innerHTML = '<div class="hint">Loading…</div>'; let d; try{ d = await arApi('GET', '/project/' + encodeURIComponent(id)); }catch(e){ box.innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
  if(!$('#arDetail') || AR_SEL !== id) return; const r = d.row, it = d.item, w = arCanWrite(), c = d.contacts || {}, cu = c.customer, us = c.us || {};
  const logs = [].concat(it.requests.map(x => ({ k: 'request', t: x.date, x })), it.receipts.map(x => ({ k: 'receipt', t: x.date, x }))).sort((a, b) => b.t.localeCompare(a.t));
  box.innerHTML = `<div class="panel"><div class="panel-head"><h3>${esc((r.code ? r.code + ' ' : '') + r.name)}</h3><span style="margin-left:auto">${arTag(r)}</span></div><div class="panel-body">
    ${arTiles([[money(r.held), 'Retainage held (' + r.pct + '%)'], [money(r.collected), 'Collected'], [money(r.owed), 'Still owed'], [r.closed ? arDate(r.expected) : (r.expected ? arDate(r.expected) : '—'), r.closed ? 'Expected by' : 'Expected (30 days after planned end)']])}
    <div class="arfld"><b>Customer / GC</b><span>${esc(r.customer || '—')}</span><b>Who to call</b><span>${cu ? esc([cu.contact, cu.phone, cu.email].filter(Boolean).join(' · ') || cu.name) + (cu.notes ? ' <span class="hint">· ' + esc(cu.notes) + '</span>' : '') : '<span class="hint">This customer is not in the CRM yet (Estimator &gt; CRM).</span>'}</span>
      <b>Our collections contact</b><span>${us.name || us.email ? esc([us.name, us.email].filter(Boolean).join(' · ')) : '<span class="hint">Not set (Project Manager &gt; Core Contacts &gt; Retainage Follow-Up).</span>'}</span></div>
    ${w ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:12px">
      <div><h4 style="margin:0 0 6px">Record a request</h4><div class="arfld"><label>Date</label><input type="date" id="rqD" value="${iso(new Date())}"><label>How</label><select id="rqM"><option value="call">Call</option><option value="email">Email</option><option value="letter">Letter</option><option value="portal">GC portal</option><option value="other">Other</option></select><label>Note</label><input id="rqN" maxlength="600" placeholder="Who you spoke with, what they said"><label>Follow up on</label><input type="date" id="rqF" value="${iso(new Date(Date.now() + 14 * 86400000))}"></div><button class="btn small primary" id="rqGo" type="button">Save request</button></div>
      <div><h4 style="margin:0 0 6px">Record retainage received</h4><div class="arfld"><label>Date</label><input type="date" id="rcD" value="${iso(new Date())}"><label>Amount</label><input id="rcA" inputmode="decimal" placeholder="${r.owed ? r.owed.toFixed(2) : '0.00'}"><label>Note</label><input id="rcN" maxlength="300" placeholder="Check number, partial release…"></div><button class="btn small primary" id="rcGo" type="button">Save payment</button></div></div>` : ''}
    <h4 style="margin:16px 0 4px">History</h4>${logs.length ? logs.map(l => `<div class="arlog${l.x.void ? ' v' : ''}"><span style="min-width:96px">${arDate(l.t)}</span><span><b>${l.k === 'receipt' ? 'Received ' + money(l.x.amount) : 'Requested (' + esc(l.x.method) + ')'}</b>${l.x.note ? ' · ' + esc(l.x.note) : ''} <span class="hint">· ${esc(l.x.by || '')}${l.x.void ? ' · voided by ' + esc(l.x.voidBy || '') : ''}</span></span>${w && !l.x.void ? `<a href="#" class="arVoid" data-k="${l.k}" data-id="${esc(l.x.id)}" style="margin-left:auto">Void</a>` : ''}</div>`).join('') : '<div class="hint">Nothing recorded yet.</div>'}
    <h4 style="margin:16px 0 4px">Notes</h4>
    <div class="arfld"><label>Lien waiver</label><input id="nL" maxlength="200" value="${esc(it.lienWaiver)}" placeholder="Needed? Signed? Date?" ${w ? '' : 'disabled'}><label>Next follow-up</label><input type="date" id="nF" value="${esc(it.nextFollowUp)}" ${w ? '' : 'disabled'}></div>
    <textarea id="nT" style="width:100%;min-height:70px" maxlength="4000" placeholder="Anything the next person should know" ${w ? '' : 'disabled'}>${esc(it.notes)}</textarea>${w ? '<div style="margin-top:6px"><button class="btn small" id="nGo" type="button">Save notes</button></div>' : ''}
    <div id="arMsg" class="hint" style="margin-top:8px;color:#b00020"></div></div></div>`;
  const done = async fn => { try{ await fn(); await arRefreshRows(); arList(); arDetail(id); }catch(e){ const m = $('#arMsg'); if(m) m.textContent = e.message; } };
  const g = k => $('#' + k).value;
  const rq = $('#rqGo'); if(rq) rq.onclick = () => done(() => arApi('POST', '/project/' + encodeURIComponent(id) + '/request', { date: g('rqD'), method: g('rqM'), note: g('rqN'), nextFollowUp: g('rqF') }));
  const rc = $('#rcGo'); if(rc) rc.onclick = () => done(() => arApi('POST', '/project/' + encodeURIComponent(id) + '/receive', { date: g('rcD'), amount: g('rcA').replace(/[$,\s]/g, ''), note: g('rcN') }));
  const ng = $('#nGo'); if(ng) ng.onclick = () => done(() => arApi('PUT', '/project/' + encodeURIComponent(id) + '/notes', { notes: g('nT'), lienWaiver: g('nL'), nextFollowUp: g('nF') }));
  box.querySelectorAll('.arVoid').forEach(a => a.onclick = e => { e.preventDefault(); if(confirm('Void this entry? It stays in the history, struck through.')) done(() => arApi('POST', '/project/' + encodeURIComponent(id) + '/void', { kind: a.dataset.k, id: a.dataset.id })); });
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
async function arRefreshRows(){ try{ AR_ROWS = (await arApi('GET', '/overview')).rows; }catch(e){} }

// ---------- Calendar ----------
async function arCal(el){
  const today = iso(new Date()); if(!AR_CAL) AR_CAL = today.slice(0, 7);
  el.innerHTML = arCss + `<div class="page-head"><div><h2>Calendar</h2></div><div style="margin-left:auto;display:flex;gap:8px;align-items:center"><button class="btn small" id="cP" type="button">‹</button><b id="cT"></b><button class="btn small" id="cN" type="button">›</button><button class="btn small" id="cTd" type="button">Today</button></div></div><div class="panel"><div class="panel-body" id="cBody"><div class="hint">Loading…</div></div></div>`;
  const shift = n => { const [y, m] = AR_CAL.split('-').map(Number), d = new Date(y, m - 1 + n, 1); AR_CAL = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); arCal(el); };
  $('#cP').onclick = () => shift(-1); $('#cN').onclick = () => shift(1); $('#cTd').onclick = () => { AR_CAL = today.slice(0, 7); arCal(el); };
  let c; try{ c = await arApi('GET', '/calendar?month=' + AR_CAL); }catch(e){ $('#cBody').innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
  if(VIEW !== 'arcal' || !$('#cBody')) return; $('#cT').textContent = anMonthLong(AR_CAL);
  const [y, m] = AR_CAL.split('-').map(Number), first = new Date(y, m - 1, 1), lead = (first.getDay() + 6) % 7, dim = new Date(y, m, 0).getDate(), cls = { expected: 'r', follow: '', request: 'b', received: 'g', task: 'b' };
  let h = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<div class="h">${d}</div>`).join('') + '<div style="border:0;background:none"></div>'.repeat(lead);
  for(let d = 1; d <= dim; d++){ const k = AR_CAL + '-' + String(d).padStart(2, '0'); h += `<div class="${k === today ? 't' : ''}">${d}${(c.days[k] || []).map(e => `<i class="${e.kind === 'task' && e.done ? 'g' : cls[e.kind] || ''}" title="${esc(e.text)}" ${e.projectId ? `data-pid="${esc(e.projectId)}"` : ''}>${esc(e.text)}</i>`).join('')}</div>`; }
  $('#cBody').innerHTML = `<div class="arcal">${h}</div><div class="hint" style="margin-top:8px">Red: retainage due. Amber: follow-up due. Blue: requests and tasks. Green: received. Click an entry to open its project.</div>`;
  document.querySelectorAll('#cBody i[data-pid]').forEach(i => i.onclick = () => { AR_SEL = i.dataset.pid; VIEW = 'arret'; render(); });
}

// ---------- Tasks ----------
async function arTasks(el){
  el.innerHTML = arCss + `<div class="page-head"><div><h2>Tasks</h2></div></div><div class="panel" style="margin-bottom:16px"><div class="panel-head"><h3>Your tasks</h3></div><div class="panel-body">${arCanWrite() ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px"><input id="tT" placeholder="New task" maxlength="300" style="flex:1;min-width:220px"><input type="date" id="tD"><button class="btn small primary" id="tGo" type="button">Add</button></div>` : ''}<div id="tList"><div class="hint">Loading…</div></div></div></div><div class="panel"><div class="panel-head"><h3>From the numbers</h3><span class="hint" style="margin:0 0 0 auto">Worked out live; they clear themselves when handled</span></div><div class="panel-body" id="tAuto"></div></div>`;
  const load = async () => {
    let r; try{ r = await arApi('GET', '/tasks'); }catch(e){ $('#tList').innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
    if(VIEW !== 'artasks' || !$('#tList')) return; const w = arCanWrite();
    $('#tList').innerHTML = r.tasks.length ? `<table class="an-tbl"><tbody>${r.tasks.map(t => `<tr><td style="width:30px"><input type="checkbox" class="tDone" data-id="${t.id}" ${t.done ? 'checked' : ''} ${w ? '' : 'disabled'}></td><td style="text-align:left;${t.done ? 'text-decoration:line-through;color:var(--text-dim)' : ''}">${esc(t.title)}</td><td>${t.due ? arDate(t.due) : ''}</td></tr>`).join('')}</tbody></table>` : '<div class="hint">No tasks yet.</div>';
    $('#tAuto').innerHTML = r.auto.length ? `<table class="an-tbl"><tbody>${r.auto.map(t => `<tr class="selrow" data-pid="${esc(t.projectId)}"><td style="text-align:left">${esc(t.title)}</td><td>${money(t.owed)}</td><td>${arDate(t.due)}</td></tr>`).join('')}</tbody></table>` : '<div class="hint">Nothing from the numbers right now.</div>';
    document.querySelectorAll('#tList .tDone').forEach(c => c.onchange = async () => { try{ await arApi('POST', '/tasks/' + c.dataset.id + '/done', { undo: !c.checked }); load(); }catch(e){ alert(e.message); } });
    document.querySelectorAll('#tAuto .selrow').forEach(r2 => r2.onclick = () => { AR_SEL = r2.dataset.pid; VIEW = 'arret'; render(); });
  };
  const go = $('#tGo'); if(go) go.onclick = async () => { const t = $('#tT').value.trim(); if(!t) return; try{ await arApi('POST', '/tasks', { title: t, due: $('#tD').value }); $('#tT').value = ''; load(); }catch(e){ alert(e.message); } };
  load();
}

// ---------- Customers & GCs ----------
async function arCrm(el){
  el.innerHTML = arCss + '<div class="page-head"><div><h2>Customers &amp; GCs</h2></div></div><div class="panel"><div class="panel-body" id="cuBody"><div class="hint">Loading…</div></div></div>';
  let r; try{ r = await arApi('GET', '/customers'); }catch(e){ $('#cuBody').innerHTML = '<div class="empty">Could not load: ' + esc(e.message) + '</div>'; return; }
  if(VIEW !== 'arcrm' || !$('#cuBody')) return;
  $('#cuBody').innerHTML = r.customers.length ? `<table class="an-tbl"><thead><tr><th style="text-align:left">Customer / GC</th><th style="text-align:left">Contact</th><th>Projects</th><th>Held</th><th>Owed</th></tr></thead><tbody>${r.customers.map(c => `<tr><td style="text-align:left">${esc(c.name)}${c.overdue ? ' <span class="artag r">' + c.overdue + ' overdue</span>' : ''}</td><td style="text-align:left">${c.gc ? esc([c.gc.contact, c.gc.phone, c.gc.email].filter(Boolean).join(' · ')) : '<span class="hint">Not in the CRM</span>'}</td><td>${c.projects}</td><td>${money(c.held)}</td><td><b>${money(c.owed)}</b></td></tr>`).join('')}</tbody></table><div class="hint" style="font-size:11.5px;margin-top:8px">Reads the Estimator's CRM, so a contact fixed there shows here. ${r.us.name || r.us.email ? 'Our collections contact: ' + esc([r.us.name, r.us.email].filter(Boolean).join(' · ')) + '.' : ''}</div>` : '<div class="hint">No retainage on any project yet.</div>';
}
