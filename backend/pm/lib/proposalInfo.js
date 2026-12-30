// What a subcontractor is allowed to see about a project. This is the ONLY place a project is turned into
// something a sub can read: it copies a short allowlist of fields out of the board. Anything not named here
// (contract value, pay apps, customer / GC, store number, contacts, project notes, other subs, other proposals,
// margins) can never reach a sub, no matter what is added to the board later.
const str = v => (v === null || v === undefined) ? '' : String(v);
const GRACE_MS = 60 * 60 * 1000; // links close one hour after the proposal deadline (we must have our subs locked in by then)

function dueMs(dueAt) { const t = dueAt ? new Date(dueAt).getTime() : NaN; return Number.isFinite(t) ? t : null; }

// Returns { project: {...safe fields} } or { closed: 'reason' } or null when the project / invitation is gone.
function infoFor(board, projectId, inviteId, now) {
  const p = (board.projects || []).find(x => x && String(x.id) === String(projectId));
  if (!p) return null;
  const b = p.bids || {};
  const inv = (b.invites || []).find(x => x && String(x.id) === String(inviteId) && !x.void);
  if (!inv) return null; // invitation was voided / removed: the link stops working
  const phases = (p.phases || []).filter(x => x && !x.void).slice().sort((a, c) => (a.number || 0) - (c.number || 0)).map(ph => ({
    id: str(ph.id), number: ph.number, plannedStart: str(ph.plannedStart).slice(0, 10), plannedEnd: str(ph.plannedEnd).slice(0, 10),
    requiredSkills: (ph.requiredSkills || []).map(str).filter(Boolean).slice(0, 30)
  }));
  const safe = {
    name: str(p.name).replace(/\s*-\s*LI-\d+\s*$/i, ''), address: str(p.address), city: str(p.city), state: str(p.state),
    plannedStart: str(p.plannedStart).slice(0, 10), plannedEnd: str(p.plannedEnd).slice(0, 10),
    requiredSkills: (p.requiredSkills || []).map(str).filter(Boolean).slice(0, 30),
    crewNeeded: Number.isFinite(Number(p.crewNeeded)) ? Number(p.crewNeeded) : null,
    phases, scope: str(b.scope), dueAt: str(b.dueAt),
    // The Scope of Work task list (the same list the PM tracks), as the Estimator wrote it.
    tasks: ((p.sow && p.sow.tasks) || []).filter(t => t && !t.void && (str(t.title).trim() || str(t.detail).trim())).slice(0, 60)
      .map(t => ({ title: str(t.title).trim().slice(0, 300), detail: str(t.detail).trim().slice(0, 3000) }))
  };
  // The sub's own contact details on file, used only to pre-fill their own form (they can change them).
  const pe = inv.personId ? (board.people || []).find(x => x && String(x.id) === String(inv.personId)) : null;
  const contact = pe ? { name: str(pe.contactName).trim().slice(0, 100), phone: str(pe.phone).trim().slice(0, 40), email: str(pe.email).trim().slice(0, 120) } : { name: '', phone: '', email: '' };
  let closed = null;
  const props = (b.proposals || []).filter(x => x && !x.void);
  if (p.status === 'Completed') closed = 'project_done';
  else if (props.some(x => x.status === 'awarded' && !(x.phaseId))) closed = 'awarded';
  else if (b.dueAt && dueMs(b.dueAt) && now > dueMs(b.dueAt) + GRACE_MS) closed = 'past_due';
  return { project: safe, contact, personName: pe ? str(pe.name).trim().slice(0, 120) : '', closed, personId: inv.personId || '', pastDue: !!(dueMs(b.dueAt) && now > dueMs(b.dueAt)) };
}

module.exports = { infoFor, GRACE_MS };
