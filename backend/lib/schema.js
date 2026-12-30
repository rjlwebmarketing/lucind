// Creates the platform tables on startup (CREATE TABLE IF NOT EXISTS: safe on every boot) and seeds the first data.
// Principle: people are NEVER deleted. A person who leaves is turned off; their id, name, username and e-mail stay on every
// record they touched, and a new hire is always a new person record.
const pool = require('../config/db');
const { ROLE_DEFAULTS, expand, PANE_KEYS } = require('./catalog');
const { hashPassword, verifyPassword, randomPassword } = require('./password');
const { newToken, sha256 } = require('./tokens');

const DDL = [
  `CREATE TABLE IF NOT EXISTS settings (
    k VARCHAR(64) NOT NULL PRIMARY KEY,
    v TEXT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS roles (
    role_key VARCHAR(32) NOT NULL PRIMARY KEY,
    label VARCHAR(80) NOT NULL,
    is_system INT NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS role_permissions (
    role_key VARCHAR(32) NOT NULL,
    perm_key VARCHAR(64) NOT NULL,
    level VARCHAR(8) NOT NULL,
    PRIMARY KEY (role_key, perm_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL UNIQUE,
    username VARCHAR(40) NULL UNIQUE,
    name VARCHAR(120) NOT NULL,
    role_key VARCHAR(32) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'active',
    password_hash VARCHAR(255) NULL,
    must_change_password INT NOT NULL DEFAULT 1,
    failed_count INT NOT NULL DEFAULT 0,
    locked_until BIGINT NOT NULL DEFAULT 0,
    last_login_at BIGINT NULL,
    created_at BIGINT NOT NULL,
    created_by BIGINT NULL,
    disabled_at BIGINT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS user_permissions (
    user_id BIGINT NOT NULL,
    perm_key VARCHAR(64) NOT NULL,
    level VARCHAR(8) NOT NULL,
    PRIMARY KEY (user_id, perm_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    last_seen BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    ip VARCHAR(64) NULL,
    ua VARCHAR(255) NULL,
    remember INT NOT NULL DEFAULT 0,
    KEY idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  `CREATE TABLE IF NOT EXISTS password_resets (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    kind VARCHAR(12) NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at BIGINT NULL,
    KEY idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,

  // Who did what, when. The name and e-mail are copied onto each row so the record stays readable after a person leaves.
  `CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    at BIGINT NOT NULL,
    user_id BIGINT NULL,
    user_name VARCHAR(120) NULL,
    user_username VARCHAR(40) NULL,
    user_email VARCHAR(190) NULL,
    action VARCHAR(64) NOT NULL,
    entity_type VARCHAR(40) NULL,
    entity_id VARCHAR(64) NULL,
    detail TEXT NULL,
    ip VARCHAR(64) NULL,
    KEY idx_at (at),
    KEY idx_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Extra roles for a person who does more than one job (their primary role stays in users.role_key). Access is the combination of all of them.
  // Notifications: one row per event; who it is for is a person or a screen (everyone holding it). Each person's dismissals are kept separately.
  `CREATE TABLE IF NOT EXISTS notifications (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    created_at BIGINT NOT NULL,
    kind VARCHAR(40) NOT NULL,
    text VARCHAR(300) NOT NULL,
    route VARCHAR(200) NULL,
    to_user BIGINT NULL,
    to_pane VARCHAR(64) NULL,
    to_level VARCHAR(8) NULL,
    from_user_id BIGINT NULL,
    from_name VARCHAR(120) NULL,
    from_username VARCHAR(40) NULL,
    resolved_at BIGINT NULL,
    KEY idx_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS access_requests (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL,
    name VARCHAR(160) NOT NULL DEFAULT '',
    status VARCHAR(10) NOT NULL DEFAULT 'pending',
    first_seen BIGINT NOT NULL,
    last_seen BIGINT NOT NULL,
    attempts INT NOT NULL DEFAULT 1,
    decided_by BIGINT NULL,
    decided_at BIGINT NULL,
    UNIQUE KEY uq_email (email)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS notification_state (
    user_id BIGINT NOT NULL,
    notification_id BIGINT NOT NULL,
    dismissed_at BIGINT NULL,
    PRIMARY KEY (user_id, notification_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS media_files (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(16) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    stored_name VARCHAR(80) NOT NULL,
    mime VARCHAR(100) NOT NULL,
    size BIGINT NOT NULL,
    sha256 CHAR(64) NOT NULL,
    kind VARCHAR(24) NOT NULL DEFAULT 'Other',
    caption VARCHAR(500) NULL,
    uploaded_by BIGINT NULL,
    uploaded_by_name VARCHAR(120) NULL,
    uploaded_by_username VARCHAR(40) NULL,
    uploaded_at BIGINT NOT NULL,
    hidden TINYINT NOT NULL DEFAULT 0,
    hidden_by_name VARCHAR(120) NULL,
    hidden_at BIGINT NULL,
    hidden_reason VARCHAR(300) NULL,
    KEY idx_entity (entity_type, entity_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS sub_links (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    person_id VARCHAR(64) NOT NULL,
    purpose VARCHAR(12) NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_by BIGINT NULL,
    created_by_name VARCHAR(120) NULL,
    created_by_email VARCHAR(190) NULL,
    sent_at BIGINT NULL,
    completed_at BIGINT NULL,
    changes_json TEXT NULL,
    pending_ein VARCHAR(20) NULL,
    uploads INT NOT NULL DEFAULT 0,
    KEY idx_sl_token (token_hash),
    KEY idx_sl_person (person_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS person_events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    at BIGINT NOT NULL,
    person_id VARCHAR(64) NOT NULL,
    kind VARCHAR(24) NOT NULL,
    text VARCHAR(500) NOT NULL,
    user_id BIGINT NULL,
    user_name VARCHAR(120) NULL,
    via_link BIGINT NULL,
    file_id BIGINT NULL,
    KEY idx_pe_person (person_id, at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS media_uploads (
    id CHAR(24) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    entity_type VARCHAR(16) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    kind VARCHAR(24) NULL,
    caption VARCHAR(500) NULL,
    size BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_estimates (
    bid_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    doc LONGTEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(120) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_sow (
    bid_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    doc LONGTEXT NOT NULL,
    complete TINYINT(1) NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(120) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS user_roles (
    user_id BIGINT NOT NULL,
    role_key VARCHAR(32) NOT NULL,
    PRIMARY KEY (user_id, role_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS id_counters (
    name VARCHAR(40) NOT NULL PRIMARY KEY,
    value BIGINT NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_bids (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    store_number VARCHAR(40) NULL,
    customer VARCHAR(200) NULL,
    address VARCHAR(255) NULL,
    city VARCHAR(100) NULL,
    state VARCHAR(40) NULL,
    lat DOUBLE NULL,
    lon DOUBLE NULL,
    amount DECIMAL(14,2) NOT NULL DEFAULT 0,
    status VARCHAR(16) NOT NULL DEFAULT 'Draft',
    owner_id BIGINT NULL,
    owner_name VARCHAR(120) NULL,
    owner_username VARCHAR(40) NULL,
    bid_due VARCHAR(10) NULL,
    bid_submitted VARCHAR(10) NULL,
    decided_on VARCHAR(10) NULL,
    start_date VARCHAR(10) NULL,
    end_date VARCHAR(10) NULL,
    notes TEXT NULL,
    archived INT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Every create/change/archive of a bid, kept forever, with who did it.
  `CREATE TABLE IF NOT EXISTS est_bid_history (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    bid_id BIGINT NOT NULL,
    at BIGINT NOT NULL,
    user_id BIGINT NULL,
    user_name VARCHAR(120) NULL,
    user_username VARCHAR(40) NULL,
    action VARCHAR(24) NOT NULL,
    changes TEXT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // The product catalog: the ~50 things Lucas buys, makes and installs, each with a standard description and a unit price.
  // Owner/Estimator edit it (pane estimator.pricebook). Nothing is deleted: an item is retired (active = 0) and stays in old estimates.
  `CREATE TABLE IF NOT EXISTS est_ai_runs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    bid_id BIGINT UNSIGNED NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'running',
    stage VARCHAR(60) NULL,
    started_by BIGINT NULL,
    started_by_name VARCHAR(120) NULL,
    started_at BIGINT NOT NULL,
    finished_at BIGINT NULL,
    model VARCHAR(80) NULL,
    error_code VARCHAR(40) NULL,
    error_msg VARCHAR(500) NULL,
    result MEDIUMTEXT NULL,
    KEY idx_bid (bid_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Estimator AI learning log (answers to the AI's questions, and how the Estimator changed the AI's lines) and the company rules the Builder approves from it.
  `CREATE TABLE IF NOT EXISTS est_ai_learn (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    bid_id BIGINT UNSIGNED NOT NULL,
    kind VARCHAR(8) NOT NULL,
    topic VARCHAR(80) NOT NULL DEFAULT '',
    question VARCHAR(600) NULL,
    answer VARCHAR(800) NULL,
    skipped TINYINT NOT NULL DEFAULT 0,
    edit_type VARCHAR(16) NULL,
    line_title VARCHAR(300) NULL,
    customer VARCHAR(200) NULL,
    state VARCHAR(10) NULL,
    user_name VARCHAR(120) NULL,
    created_at BIGINT NOT NULL,
    KEY idx_kind (kind, id), KEY idx_bid (bid_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_ai_rules (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    scope VARCHAR(10) NOT NULL DEFAULT 'all',
    customer VARCHAR(200) NULL,
    text VARCHAR(700) NOT NULL,
    topic VARCHAR(80) NULL,
    response TEXT NULL,
    from_key VARCHAR(120) NULL,
    active TINYINT NOT NULL DEFAULT 1,
    created_by VARCHAR(120) NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_catalog (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    category VARCHAR(40) NOT NULL DEFAULT 'Materials',
    name VARCHAR(200) NOT NULL,
    stock_no VARCHAR(80) NULL,
    description TEXT NULL,
    unit VARCHAR(24) NOT NULL DEFAULT 'ea',
    unit_price DECIMAL(14,2) NULL,
    taxable INT NOT NULL DEFAULT 1,
    notes TEXT NULL,
    source VARCHAR(120) NULL,
    active INT NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(120) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_contracts (
    project_id VARCHAR(64) NOT NULL PRIMARY KEY,
    bid_id BIGINT UNSIGNED NOT NULL,
    file_id BIGINT UNSIGNED NOT NULL,
    received_on VARCHAR(10) NULL,
    contract_date VARCHAR(10) NULL,
    retention_pct DECIMAL(5,2) NULL,
    contract_number VARCHAR(120) NULL,
    contract_amount DECIMAL(14,2) NULL,
    payment_terms VARCHAR(300) NULL,
    ai_fields VARCHAR(300) NULL,
    created_by BIGINT NULL, created_by_name VARCHAR(160) NULL, created_at BIGINT NOT NULL,
    updated_by BIGINT NULL, updated_by_name VARCHAR(160) NULL, updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_contract_history (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    project_id VARCHAR(64) NOT NULL,
    at BIGINT NOT NULL,
    user_id BIGINT NULL, user_name VARCHAR(160) NULL,
    action VARCHAR(20) NOT NULL,
    changes MEDIUMTEXT NULL,
    INDEX (project_id, at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_tasks (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    bid_id BIGINT UNSIGNED NULL,
    text VARCHAR(300) NOT NULL,
    due VARCHAR(10) NULL,
    done TINYINT NOT NULL DEFAULT 0,
    done_at BIGINT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_user (user_id, done)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_catalog_images (
    item_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    mime VARCHAR(40) NOT NULL,
    size INT NOT NULL,
    data MEDIUMBLOB NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(120) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_gcs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    aka TEXT NULL,
    contact VARCHAR(160) NULL,
    phone VARCHAR(60) NULL,
    email VARCHAR(160) NULL,
    address VARCHAR(255) NULL,
    city VARCHAR(100) NULL,
    state VARCHAR(40) NULL,
    zip VARCHAR(20) NULL,
    notes TEXT NULL,
    active INT NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(120) NULL,
    KEY ix_gc_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_gc_history (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    gc_id BIGINT UNSIGNED NOT NULL,
    at BIGINT NOT NULL,
    user_id BIGINT UNSIGNED NULL,
    user_name VARCHAR(120) NULL,
    user_username VARCHAR(80) NULL,
    action VARCHAR(24) NOT NULL,
    changes TEXT NULL,
    KEY ix_gch (gc_id, at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_catalog_cats (
    name VARCHAR(40) NOT NULL PRIMARY KEY,
    sort_no INT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    created_by VARCHAR(120) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Share links: a project file sent to someone outside the company. Only a hash of the secret is stored; every open is logged.
  `CREATE TABLE IF NOT EXISTS media_shares (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    project_id VARCHAR(64) NOT NULL,
    file_ids TEXT NOT NULL,
    recipient VARCHAR(120) NULL,
    note VARCHAR(1000) NULL,
    allow_download TINYINT NOT NULL DEFAULT 1,
    passcode_hash VARCHAR(255) NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    revoked_at BIGINT NULL,
    revoked_by VARCHAR(120) NULL,
    created_by BIGINT NULL,
    created_by_name VARCHAR(120) NULL,
    created_by_username VARCHAR(40) NULL,
    UNIQUE KEY uq_token (token_hash),
    KEY idx_project (project_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS media_share_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    share_id BIGINT UNSIGNED NOT NULL,
    at BIGINT NOT NULL,
    action VARCHAR(16) NOT NULL,
    ip VARCHAR(64) NULL,
    ua VARCHAR(200) NULL,
    file_name VARCHAR(200) NULL,
    KEY idx_share (share_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS est_quotas (
    user_id BIGINT NOT NULL PRIMARY KEY,
    bid_target DECIMAL(14,2) NOT NULL,
    conv_target DOUBLE NOT NULL,
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

async function getSetting(k, dflt){ const [r] = await pool.query('SELECT v FROM settings WHERE k = ?', [k]); return r.length ? r[0].v : dflt; }
async function setSetting(k, v){
  const [r] = await pool.query('SELECT k FROM settings WHERE k = ?', [k]);
  if(r.length) await pool.query('UPDATE settings SET v = ? WHERE k = ?', [String(v), k]);
  else await pool.query('INSERT INTO settings (k, v) VALUES (?, ?)', [k, String(v)]);
}

// v10.15: a "General" catalog bubble holds the five items every estimate starts with. Runs once; after that the Estimator's own edits to the catalog are left alone.
async function upgradeCatalogGeneral(){
  if(await getSetting('catalog_general_v1015', '')) return;
  const now = Date.now(), find = async likes => { for(const like of [].concat(likes)){ const [r] = await pool.query('SELECT id, category FROM est_catalog WHERE name LIKE ? ORDER BY active DESC, id LIMIT 1', [like]); if(r[0]) return r[0]; } return null; };
  const [cc] = await pool.query('SELECT COUNT(*) AS n FROM est_catalog_cats');
  if(Number(cc[0].n) > 0) await pool.query('INSERT IGNORE INTO est_catalog_cats (name, sort_no, created_at, created_by) VALUES (?, ?, ?, ?)', ['General', -1, now, 'System']);
  const want = [
    { like: 'Mobilization%', name: 'Mobilization Fee', description: 'Mobilization Fee (mobilizations QTY) - distance, repetitive visits, insurance, job training, preparation of materials, tools, consumables, fuel loading and wear/tear', unit: 'ea' },
    { like: ['Regional Fuel%', 'Fuel%', 'Diesel%'], name: 'Regional Fuel Cost Increase', description: 'Regional Fuel Cost Increase - Southeast Fuel Surcharge Increase @ Avg. 30% = $250.00 each truck per mobilization', unit: 'ea' },
    { like: 'Lodging%', name: 'Lodging & Per Diem', description: 'Lodging & Per Diem (estimated days)', unit: 'day' },
    { like: 'Equipment%', name: 'Equipment and Transport', description: 'Equipment + Transport', unit: 'ea' },
    { like: 'Admin%', name: 'Administrative, Tax Application Fee & Project Insurance', description: 'Administrative, Tax Application Fee & Project Insurance', unit: 'ea' }
  ];
  for(const w of want){
    const it = await find(w.like);
    if(it){ if(it.category !== 'General') await pool.query('UPDATE est_catalog SET category = ?, updated_at = ?, updated_by = ? WHERE id = ?', ['General', now, 'System', it.id]); }
    else await pool.query('INSERT INTO est_catalog (category, name, stock_no, description, unit, unit_price, taxable, notes, source, icon, active, created_at, updated_at, updated_by) VALUES (?, ?, NULL, ?, ?, NULL, 0, NULL, ?, NULL, 1, ?, ?, ?)', ['General', w.name, w.description, w.unit, 'General starting items', now, now, 'System']);
  }
  // the old "Lodging & Per Diem" bubble only ever held that one item; it goes once nothing is filed under it
  const [n] = await pool.query("SELECT COUNT(*) AS n FROM est_catalog WHERE category = 'Lodging & Per Diem'");
  if(Number(n[0].n) === 0) await pool.query("DELETE FROM est_catalog_cats WHERE name = 'Lodging & Per Diem'");
  await setSetting('catalog_general_v1015', String(now));
}

// v10.16: every catalog item can say which estimate sections it typically goes in (est_catalog.sections, keys from lib/structure.js). Runs once: tags the five General items,
// then files one catalog item per bullet of the standard outline (no price until the Estimator sets one), under a Structural Steel or Roofing bubble.
async function upgradeCatalogStructure(){
  if(await getSetting('catalog_structure_v1016', '')) return;
  const { STRUCT, GENERAL } = require('./structure'), now = Date.now();
  const [cc] = await pool.query('SELECT COUNT(*) AS n FROM est_catalog_cats');
  if(Number(cc[0].n) > 0) for(const c of ['Structural Steel', 'Roofing']) await pool.query('INSERT IGNORE INTO est_catalog_cats (name, sort_no, created_at, created_by) VALUES (?, ?, ?, ?)', [c, 50, now, 'System']);
  const tag = async (id, key) => { const [r] = await pool.query('SELECT sections FROM est_catalog WHERE id = ?', [id]); const have = String((r[0] && r[0].sections) || '').split('|').filter(Boolean); if(!have.includes(key)){ have.push(key); await pool.query('UPDATE est_catalog SET sections = ? WHERE id = ?', [have.join('|'), id]); } };
  const gen = [['Mobilization%'], ['Regional Fuel%', 'Fuel%', 'Diesel%'], ['Lodging%'], ['Equipment%'], ['Admin%']];
  for(const likes of gen) for(const like of likes){ const [r] = await pool.query("SELECT id FROM est_catalog WHERE name LIKE ? AND category = 'General' ORDER BY active DESC, id LIMIT 1", [like]); if(r[0]){ await tag(r[0].id, GENERAL); break; } }
  for(const sec of STRUCT){
    for(const name of sec.items){
      if(sec.key === GENERAL && !/engineering/i.test(name)) continue;   // the other four General bullets are the items already there
      const [r] = await pool.query('SELECT id FROM est_catalog WHERE LOWER(name) = LOWER(?) ORDER BY active DESC, id LIMIT 1', [name]);
      let id = r[0] && r[0].id;
      if(!id){ const [ins] = await pool.query('INSERT INTO est_catalog (category, name, stock_no, description, unit, unit_price, taxable, notes, source, icon, active, created_at, updated_at, updated_by) VALUES (?, ?, NULL, ?, ?, NULL, 1, NULL, ?, NULL, 1, ?, ?, ?)', [sec.scope === 'General' ? 'General' : sec.scope, name, name, 'ea', 'Standard estimate outline', now, now, 'System']); id = ins.insertId; }
      await tag(id, sec.key);
    }
  }
  await setSetting('catalog_structure_v1016', String(now));
}

async function seedRoles(){
  const [have] = await pool.query('SELECT role_key FROM roles');
  const haveSet = new Set(have.map(r => r.role_key));
  for(const [key, def] of Object.entries(ROLE_DEFAULTS)){
    if(haveSet.has(key)) continue;
    await pool.query('INSERT INTO roles (role_key, label, is_system) VALUES (?, ?, ?)', [key, def.label, def.system ? 1 : 0]);
    const full = expand(def.perms);
    for(const k of PANE_KEYS) await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?, ?, ?)', [key, k, full[k]]);
  }
}
// First boot only: create the Builder account. The Builder cannot be locked out by role edits.
// One-time template upgrades for databases seeded by an earlier version.
async function upgradeRoleTemplates(){
  if(await getSetting('tpl_owner_users_write', '') === '1') return;
  // The Owner can add, turn off and reset people (never the Builder, never role templates or sensitive/admin access).
  await pool.query("UPDATE role_permissions SET level = 'write' WHERE role_key = 'owner' AND perm_key = 'admin.users' AND level = 'read'");
  await setSetting('tpl_owner_users_write', '1');
}
// v10.4: the Owner gets the new Core Contacts pane (who internal emails go to).
// v10.8: every bid's state becomes its two-letter code ("Nebraska", "ne " -> NE) so state totals (Tax Watch) never split. Runs once; text that is not a state is left as typed.
async function upgradeStatesV108(){
  if(await getSetting('states_v108', '') === '1') return;
  const { normState } = require('./states');
  const [rows] = await pool.query("SELECT DISTINCT state FROM est_bids WHERE state IS NOT NULL AND state <> ''");
  for(const r of rows){ const c = normState(r.state); if(c && c !== r.state) await pool.query('UPDATE est_bids SET state = ? WHERE state = ?', [c, r.state]); }
  await setSetting('states_v108', '1');
}
async function upgradeTemplatesV1012(){
  if(await getSetting('tpl_v1012_pricebook', '') === '1') return;
  await pool.query("DELETE FROM role_permissions WHERE role_key = 'estimator' AND perm_key = 'estimator.pricebook'");
  await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?,?,?)', ['estimator', 'estimator.pricebook', 'write']);
  await setSetting('tpl_v1012_pricebook', '1');
}
async function upgradeTemplatesV104(){
  if(await getSetting('tpl_v104_contacts', '') === '1') return;
  await pool.query("DELETE FROM role_permissions WHERE role_key = 'owner' AND perm_key = 'admin.contacts'");
  await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?,?,?)', ['owner', 'admin.contacts', 'write']);
  await setSetting('tpl_v104_contacts', '1');
}
// v5: the Estimator branch. The Owner gets the new Analytics pane; the Estimator may view (not manage) crew & subs and see the calendar.
async function upgradeTemplatesV5(){
  if(await getSetting('tpl_v5_estimator', '') === '1') return;
  const set = async (role, key, level) => { await pool.query('DELETE FROM role_permissions WHERE role_key = ? AND perm_key = ?', [role, key]); await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?, ?, ?)', [role, key, level]); };
  await set('owner', 'admin.analytics', 'write');
  // PMs are handed won jobs, not bids: no looking back into the Estimator unless the Owner grants view-only per person.
  await pool.query("DELETE FROM role_permissions WHERE role_key = 'pm' AND perm_key LIKE 'estimator.%'");
  await pool.query("DELETE FROM role_permissions WHERE role_key = 'estimator' AND perm_key = 'pm.proposals'");   // sub proposals are a PM-only screen
  await set('estimator', 'pm.people', 'read'); await set('estimator', 'pm.calendar', 'read');
  await setSetting('tpl_v5_estimator', '1');
}
// v10.32: the Owner tab. Only the Owner role gets it (the Builder holds every pane already).
async function upgradeTemplatesV1032(){
  if(await getSetting('tpl_v1032_owner', '') === '1') return;
  await pool.query("DELETE FROM role_permissions WHERE role_key = 'owner' AND perm_key = 'owner.main'");
  await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?,?,?)', ['owner', 'owner.main', 'write']);
  await setSetting('tpl_v1032_owner', '1');
}
// v10.33: AR / AP. Only the Owner and the AR / AP role get the pane (the Builder holds every pane already).
async function upgradeTemplatesV1033(){
  await pool.query(`CREATE TABLE IF NOT EXISTS ar_items (project_id VARCHAR(64) NOT NULL PRIMARY KEY, data MEDIUMTEXT NOT NULL, updated_at BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS ar_tasks (id BIGINT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(300) NOT NULL, project_id VARCHAR(64) NULL, due VARCHAR(10) NULL, done_at BIGINT NULL,
    created_by BIGINT NULL, created_by_name VARCHAR(120) NULL, created_at BIGINT NOT NULL, KEY (due)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  if(await getSetting('tpl_v1033_ar', '') === '1') return;
  for(const rk of ['owner', 'ar_ap']){
    const [r] = await pool.query('SELECT 1 FROM roles WHERE role_key = ?', [rk]); if(!r.length) continue;
    await pool.query("DELETE FROM role_permissions WHERE role_key = ? AND perm_key = 'ar.main'", [rk]);
    await pool.query('INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?,?,?)', [rk, 'ar.main', 'write']);
  }
  await setSetting('tpl_v1033_ar', '1');
}
// v10.33.2: Google Drive is no longer used to bring projects in. The saved import connection (a read-only token and the folder list) is wiped once. Files already copied stay where they are; the closing-packet archive connection is separate and untouched.
async function dropDriveImportV10332(){
  if(await getSetting('tpl_v10332_nodrive', '') === '1') return;
  for(const k of ['gdrive_refresh_token', 'gdrive_account', 'gdrive_roots']) await pool.query('DELETE FROM settings WHERE k = ?', [k]);
  await setSetting('tpl_v10332_nodrive', '1');
}
// v10: the PM can view the product catalog (to price change orders / addendums); only Owner and Estimator edit it. Adds the new pane to roles seeded earlier.
async function upgradeTemplatesV10(){
  if(await getSetting('tpl_v10_catalog', '') === '1') return;
  const [roles] = await pool.query('SELECT role_key FROM roles');
  for(const r of roles){
    const level = r.role_key === 'builder' || r.role_key === 'owner' ? 'write' : (r.role_key === 'pm' || r.role_key === 'estimator') ? 'read' : 'none';
    const [x] = await pool.query("SELECT 1 FROM role_permissions WHERE role_key = ? AND perm_key = 'pm.catalog'", [r.role_key]);
    if(!x.length) await pool.query("INSERT INTO role_permissions (role_key, perm_key, level) VALUES (?, 'pm.catalog', ?)", [r.role_key, level]);
  }
  await setSetting('tpl_v10_catalog', '1');
}
// The Builder's back-door password lives in the server setting BUILDER_PASSWORD. When it is set, the Builder's password is made to match it every time the server starts, so changing the setting in Railway and redeploying is how it is reset. Unset = nothing changes.
async function syncBuilderPassword(){
  const pw = process.env.BUILDER_PASSWORD || ''; if(!pw) return;
  if(pw.length < 12){ console.warn('[setup] BUILDER_PASSWORD is shorter than 12 characters, so it was ignored.'); return; }
  const email = String(process.env.BUILDER_EMAIL || '').trim().toLowerCase();
  const [rows] = email ? await pool.query("SELECT id, password_hash FROM users WHERE role_key = 'builder' AND email = ?", [email]) : await pool.query("SELECT id, password_hash FROM users WHERE role_key = 'builder' ORDER BY id LIMIT 1");
  const u = rows[0]; if(!u) return;
  let same = false; try{ same = !!u.password_hash && await verifyPassword(pw, u.password_hash); }catch(e){}
  if(same) return;
  await pool.query('UPDATE users SET password_hash = ?, must_change_password = 0, failed_count = 0, locked_until = 0 WHERE id = ?', [await hashPassword(pw), u.id]);
  await pool.query("DELETE FROM sessions WHERE user_id = ?", [u.id]).catch(() => {});
  await pool.query('INSERT INTO audit_log (at, user_id, user_name, user_email, action, entity_type, entity_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [Date.now(), null, 'System', null, 'user.builder_password_synced', 'user', String(u.id), null]).catch(() => {});
  console.log('[setup] The Builder password was set from BUILDER_PASSWORD.');
}
async function bootstrapBuilder(){
  const [n] = await pool.query('SELECT COUNT(*) AS c FROM users');
  if(Number(n[0].c) > 0) return;
  const email = String(process.env.BUILDER_EMAIL || '').trim().toLowerCase();
  if(!email){ console.warn('[setup] No users yet. Set BUILDER_EMAIL (and BUILDER_INITIAL_PASSWORD) and restart to create the Builder account.'); return; }
  const name = process.env.BUILDER_NAME || 'Builder';
  const pw = process.env.BUILDER_INITIAL_PASSWORD || '';
  const now = Date.now();
  const hash = pw ? await hashPassword(pw) : null;
  const uname = await freeUsername(String(process.env.BUILDER_USERNAME || '').trim().toLowerCase() || usernameFromEmail(email));
  const [ins] = await pool.query('INSERT INTO users (email, username, name, role_key, status, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [email, uname, name, 'builder', 'active', hash, 1, now]);
  await pool.query('INSERT INTO audit_log (at, user_id, user_name, user_email, action, entity_type, entity_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [now, null, 'System', null, 'user.bootstrap_builder', 'user', String(ins.insertId), JSON.stringify({ email })]);
  if(!pw){
    // No password supplied: write a one-time setup link to the server log (valid 24h).
    const token = newToken();
    await pool.query('INSERT INTO password_resets (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', [sha256(token), ins.insertId, 'invite', now, now + 24 * 3600 * 1000]);
    const base = process.env.APP_URL || 'https://go.lucasindustrial.us';
    console.log(`[setup] Builder created for ${email}. One-time password setup link (24h): ${base}/reset?token=${token}`);
  } else console.log(`[setup] Builder created for ${email}. They must change the initial password at first login.`);
}
// Usernames: lowercase letters, digits, dot, dash, underscore. Sign-in accepts the username OR the email; resets always go to the email.
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,38}$/;
const usernameFromEmail = e => String(e || '').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[^a-z0-9]+/, '').slice(0, 30) || 'user';
async function freeUsername(base, exceptId){
  let name = base, n = 1;
  for(;;){
    const [r] = await pool.query('SELECT id FROM users WHERE username = ?' + (exceptId ? ' AND id <> ?' : ''), exceptId ? [name, exceptId] : [name]);
    if(!r.length) return name;
    n++; name = base.slice(0, 36) + n;
  }
}
// Databases created before usernames existed get the column added and filled in (from the email name) on the next boot.
async function migrateUsernames(){
  try{ await pool.query('ALTER TABLE users ADD COLUMN username VARCHAR(40) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE users ADD COLUMN phone VARCHAR(40) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('CREATE UNIQUE INDEX uq_users_username ON users (username)'); }catch(e){ /* already there */ }
  const [rows] = await pool.query('SELECT id, email FROM users WHERE username IS NULL');
  for(const u of rows) await pool.query('UPDATE users SET username = ? WHERE id = ?', [await freeUsername(usernameFromEmail(u.email), u.id), u.id]);
}
// Sign in with Google (v10.10.0): how each person may sign in ('both' = Google or password, 'google' = Google only) and the Google account id once linked.
async function migrateGoogleSignin(){
  try{ await pool.query("ALTER TABLE users ADD COLUMN auth_mode VARCHAR(8) NOT NULL DEFAULT 'both'"); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE users ADD COLUMN google_sub VARCHAR(64) NULL'); }catch(e){ /* already there */ }
}
async function ensureSchema(){
  for(const sql of DDL) await pool.query(sql);
  await require('./editlock').ensure();
  try{ await pool.query('ALTER TABLE sessions ADD COLUMN remember INT NOT NULL DEFAULT 0'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN project_id VARCHAR(64) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN project_code VARCHAR(16) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD UNIQUE INDEX uq_bid_code (project_code)'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN cloned_from BIGINT UNSIGNED NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN cloned_parent BIGINT UNSIGNED NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN icon VARCHAR(24) NULL'); }catch(e){ /* already there */ }
  // the project name is made from a location name + store # (v10.13)
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN location_name VARCHAR(160) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN legacy_number VARCHAR(40) NULL'); }catch(e){ /* already there */ }
  // CRM entries can be general contractors or direct customers (v10.13)
  try{ await pool.query("ALTER TABLE est_gcs ADD COLUMN kind VARCHAR(12) NOT NULL DEFAULT 'gc'"); }catch(e){ /* already there */ }
  // cost pricing (v10.12): an item can be priced from material cost + labor cost + markup instead of one firm number
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN cost_mode INT NOT NULL DEFAULT 0'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN material_cost DECIMAL(14,2) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN labor_cost DECIMAL(14,2) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN markup_pct DECIMAL(7,2) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN deleted_at BIGINT NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN merged_into BIGINT NULL'); }catch(e){ /* already there */ }
  // won or lost by section (v10.25): the master bid keeps its full amount here while only the won sections are counted
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN full_amount DECIMAL(14,2) NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('CREATE TABLE IF NOT EXISTS est_scope_status (bid_id BIGINT NOT NULL, scope VARCHAR(80) NOT NULL, status VARCHAR(8) NOT NULL, decided_on VARCHAR(10) NULL, set_by VARCHAR(80) NULL, set_at BIGINT NOT NULL, PRIMARY KEY (bid_id, scope))'); }catch(e){ console.error('est_scope_status', e.message); }
  try{ await pool.query('ALTER TABLE media_files ADD COLUMN share_ok TINYINT NULL'); }catch(e){ /* already there */ }
  try{ await pool.query('ALTER TABLE sub_links ADD COLUMN asked VARCHAR(300) NULL'); }catch(e){ /* already there */ }   // what the link asked the sub for, shown to the PM as a reminder until the sub answers
  try{ await pool.query('ALTER TABLE est_bids ADD COLUMN credit_user_id BIGINT NULL'); }catch(e){ /* already there */ }   // the Estimator who gets the money credit once a bid is handed off (locks at hand-off; before that credit follows the owner)
  try{ await pool.query('UPDATE est_bids SET credit_user_id = owner_id WHERE project_id IS NOT NULL AND credit_user_id IS NULL AND owner_id IS NOT NULL'); }catch(e){ console.error('credit backfill failed', e.message); }
  try{ await pool.query('ALTER TABLE media_files ADD COLUMN legacy_from VARCHAR(40) NULL'); }catch(e){ /* already there */ }   // a file carried into a clone from the original bid (its code); shown under the Legacy filter
  try{ await pool.query('ALTER TABLE audit_log ADD COLUMN user_username VARCHAR(40) NULL'); }catch(e){ /* already there */ }
  try{ await require('./codes').backfillBidCodes(); }catch(e){ console.error('bid code backfill failed', e); }
  await migrateUsernames();
  try{ await upgradeCatalogGeneral(); }catch(e){ console.error('catalog General upgrade failed', e); }
  try{ await pool.query('ALTER TABLE est_catalog ADD COLUMN sections VARCHAR(600) NULL'); }catch(e){}
  try{ await upgradeCatalogStructure(); }catch(e){ console.error('catalog structure upgrade failed', e); }
  await seedRoles(); await upgradeRoleTemplates(); await upgradeTemplatesV5(); await upgradeTemplatesV1032(); await upgradeTemplatesV1033(); await dropDriveImportV10332(); await upgradeTemplatesV10(); await upgradeTemplatesV104(); await upgradeTemplatesV1012(); await upgradeStatesV108(); await migrateGoogleSignin(); await bootstrapBuilder(); await syncBuilderPassword();
}
module.exports = { ensureSchema, getSetting, setSetting, USERNAME_RE, usernameFromEmail, freeUsername };
