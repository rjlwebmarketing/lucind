// Merge older estimates that are pieces of one project (split bids). The lowest estimate number becomes the project; the other
// estimates are tucked under it (hidden from the lists, still open from the project's "Estimates in this project" card), their
// PDFs and files are filed on the project, and the project's amount is the total. Nothing is deleted, and every merge can be undone.
const fs = require('fs');
const path = require('path');

const sets = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'legacy-sets.json'), 'utf8'));
let ready = false;
async function ensure(pool){
  if(ready) return;
  await pool.query('CREATE TABLE IF NOT EXISTS est_legacy_sets (set_key VARCHAR(20) NOT NULL PRIMARY KEY, status VARCHAR(12) NOT NULL, members TEXT NULL, decided_by VARCHAR(120) NULL, decided_at BIGINT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  await pool.query('CREATE TABLE IF NOT EXISTS est_legacy_merges (set_key VARCHAR(20) NOT NULL PRIMARY KEY, master_id BIGINT NOT NULL, members TEXT NOT NULL, prev_amount DECIMAL(14,2) NOT NULL, prev_notes MEDIUMTEXT NULL, linked TEXT NULL, merged_by VARCHAR(120) NULL, merged_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4');
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN merged_into BIGINT NULL'); }catch(e){ /* already there */ }
  ready = true;
}
const scopeOf = n => (/Scope:\s*([^.\n]+)/.exec(n || '') || [, ''])[1].trim();

async function plan(pool, only){
  await ensure(pool);
  const all = sets().filter(s => !only || only.includes(s.key));
  const nums = [...new Set(all.flatMap(s => s.members))];
  const [rows] = nums.length ? await pool.query(`SELECT id, legacy_number, name, amount, status, project_id, deleted_at, merged_into, notes, bid_submitted FROM est_bids WHERE legacy_number IN (${nums.map(() => '?').join(',')})`, nums) : [[]];
  const by = new Map(rows.map(r => [String(r.legacy_number), r]));
  const [dec] = await pool.query('SELECT set_key, status, members FROM est_legacy_sets'); const dm = new Map(dec.map(d => [d.set_key, d]));
  const merge = [], skipped = [];
  for(const s of all){
    const d = dm.get(s.key);
    if(d && d.status === 'merged') { skipped.push({ key: s.key, reason: 'already merged' }); continue; }
    if(d && d.status === 'rejected') { skipped.push({ key: s.key, reason: 'marked not related' }); continue; }
    if(s.mixed) { skipped.push({ key: s.key, reason: 'different stores or GCs: left for review' }); continue; }
    const keep = d && d.members ? JSON.parse(d.members) : null;
    const mem = s.members.filter(n => !keep || keep.includes(n)).map(n => by.get(n)).filter(Boolean);
    if(mem.length < 2) { skipped.push({ key: s.key, reason: 'fewer than two estimates found' }); continue; }
    if(mem.some(r => r.status !== 'Legacy' || r.project_id || r.deleted_at || r.merged_into)) { skipped.push({ key: s.key, reason: 'one of them is already Won, Lost, handed off or hidden' }); continue; }
    mem.sort((a, b) => Number(a.legacy_number) - Number(b.legacy_number));
    merge.push({ key: s.key, master: Number(mem[0].id), masterLegacy: String(mem[0].legacy_number), members: mem.map(r => ({ id: Number(r.id), legacy: String(r.legacy_number), scope: scopeOf(r.notes), amount: Number(r.amount) })), total: Math.round(mem.reduce((t, r) => t + Number(r.amount), 0) * 100) / 100, prevAmount: Number(mem[0].amount) });
  }
  return { merge, skipped };
}
const hist = (pool, id, user, action, changes) => pool.query('INSERT INTO est_bid_history (bid_id, at, user_id, user_name, user_username, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, Date.now(), user.id || null, user.name || null, user.username || null, action, changes ? JSON.stringify(changes) : null]);

async function apply(pool, user, p){
  const now = Date.now(); let done = 0, filesLinked = 0;
  for(const m of p.merge){
    const pieces = m.members.filter(x => x.id !== m.master);
    const [mb] = await pool.query('SELECT amount, notes FROM est_bids WHERE id = ?', [m.master]);
    const prevNotes = mb[0].notes || '';
    // files: every piece's files are also filed on the project (same stored file, one more row)
    const [have] = await pool.query("SELECT sha256 FROM media_files WHERE entity_type = 'bid' AND entity_id = ?", [String(m.master)]); const sha = new Set(have.map(h => h.sha256)); const linked = [];
    for(const pc of pieces){
      const [fs_] = await pool.query("SELECT name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at FROM media_files WHERE entity_type = 'bid' AND entity_id = ? AND hidden = 0", [String(pc.id)]);
      for(const f of fs_){
        if(sha.has(f.sha256)) continue; sha.add(f.sha256);
        const [r] = await pool.query('INSERT INTO media_files (entity_type, entity_id, name, stored_name, mime, size, sha256, kind, caption, uploaded_by, uploaded_by_name, uploaded_by_username, uploaded_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
          ['bid', String(m.master), f.name, f.stored_name, f.mime, f.size, f.sha256, f.kind, ('From estimate #' + pc.legacy + (pc.scope ? ' (' + pc.scope + ')' : '') + (f.caption ? ': ' + f.caption : '')).slice(0, 500), f.uploaded_by, f.uploaded_by_name, f.uploaded_by_username, f.uploaded_at]);
        linked.push(Number(r.insertId)); filesLinked++;
      }
    }
    const line = 'Merged estimates: ' + m.members.map(x => '#' + x.legacy + (x.scope ? ' ' + x.scope : '') + ' $' + Math.round(x.amount).toLocaleString('en-US')).join('; ') + '.';
    await pool.query('UPDATE est_bids SET amount = ?, notes = ?, updated_at = ? WHERE id = ?', [m.total, (prevNotes ? prevNotes + '\n' : '') + line, now, m.master]);
    for(const pc of pieces){ await pool.query('UPDATE est_bids SET merged_into = ?, archived = 1, deleted_at = ?, updated_at = ? WHERE id = ?', [m.master, now, now, pc.id]); await hist(pool, pc.id, user, 'merged', { into: m.master }); }
    await hist(pool, m.master, user, 'merge', { pieces: pieces.map(x => x.legacy), total: m.total });
    await pool.query('INSERT INTO est_legacy_merges (set_key, master_id, members, prev_amount, prev_notes, linked, merged_by, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE master_id = VALUES(master_id), members = VALUES(members), prev_amount = VALUES(prev_amount), prev_notes = VALUES(prev_notes), linked = VALUES(linked), merged_by = VALUES(merged_by), merged_at = VALUES(merged_at)',
      [m.key, m.master, JSON.stringify(m.members), m.prevAmount, prevNotes, JSON.stringify(linked), user.name || '', now]);
    await pool.query("INSERT INTO est_legacy_sets (set_key, status, members, decided_by, decided_at) VALUES (?, 'merged', ?, ?, ?) ON DUPLICATE KEY UPDATE status = 'merged', decided_by = VALUES(decided_by), decided_at = VALUES(decided_at)", [m.key, JSON.stringify(m.members.map(x => x.legacy)), user.name || '', now]);
    done++;
  }
  return { sets: done, filesLinked };
}
async function undo(pool, user, key){
  await ensure(pool);
  const [r] = await pool.query('SELECT * FROM est_legacy_merges WHERE set_key = ?', [key]); if(!r.length) return { ok: false, error: 'not_merged' };
  const m = r[0], mem = JSON.parse(m.members), now = Date.now();
  for(const x of mem){ if(x.id === Number(m.master_id)) continue; await pool.query('UPDATE est_bids SET merged_into = NULL, archived = 0, deleted_at = NULL, updated_at = ? WHERE id = ?', [now, x.id]); await hist(pool, x.id, user, 'unmerged', null); }
  await pool.query('UPDATE est_bids SET amount = ?, notes = ?, updated_at = ? WHERE id = ?', [m.prev_amount, m.prev_notes || '', now, m.master_id]);
  const linked = JSON.parse(m.linked || '[]');
  if(linked.length) await pool.query("UPDATE media_files SET hidden = 1, hidden_by_name = ?, hidden_at = ?, hidden_reason = 'Merge undone' WHERE id IN (?)", [user.name || '', now, linked]);
  await hist(pool, Number(m.master_id), user, 'unmerge', null);
  await pool.query('DELETE FROM est_legacy_merges WHERE set_key = ?', [key]);
  await pool.query("UPDATE est_legacy_sets SET status = 'open', decided_by = ?, decided_at = ? WHERE set_key = ?", [user.name || '', now, key]);
  return { ok: true };
}
module.exports = { sets, ensure, plan, apply, undo, scopeOf };
