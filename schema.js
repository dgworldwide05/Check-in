// Safe, repeatable database upgrade. It only ADDS tables, columns and links.
// It never deletes or empties a members, leaders or attendance row.
const { q, tx } = require('../db');
const roster = require('../roster-data');
const { randomCode, memberCode, visitorCode, phoneVariants, sameName, deptList, weekday, audit } = require('./util');

const SCHEMA_VERSION = '2';
const DEFAULT_LEADERS = ['Ps. Loretta Essien', 'DNC NATHANIEL', 'DCN ISAAC', 'SHP OLIVER', 'DCNS GIFTY', 'PS BISMARK', 'DCNS IRENE', 'Deacon Tom', 'DCN ASAMOAH', 'DNC ELLA NORTEY'];
const DEFAULT_DEPARTMENTS = ['Dwellers Singers', 'Ushers', 'Media and Technical', 'Communion', 'Prayer', 'Rego'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const hasTable = async (t) => !!(await q('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t])).length;
const column = async (t, c) => (await q('SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [t, c]))[0];
async function indexes(table) {
  const rows = await q(`SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS col FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [table]);
  const map = new Map();
  rows.forEach((r) => {
    if (!map.has(r.name)) map.set(r.name, { name: r.name, unique: !Number(r.nonUnique), cols: [] });
    map.get(r.name).cols.push(r.col.toLowerCase());
  });
  return [...map.values()];
}
async function addColumn(t, c, def) { if (!(await column(t, c))) await q(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); }
async function addIndex(t, name, cols, unique) {
  if (!(await indexes(t)).some((i) => i.name === name)) await q(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${t} (${cols})`);
}

async function isMigrated() {
  if (!(await hasTable('app_meta'))) return false;
  const [r] = await q("SELECT v FROM app_meta WHERE k = 'schema_version'");
  return r?.v === SCHEMA_VERSION;
}

async function tables() {
  await q(`CREATE TABLE IF NOT EXISTS app_meta (k VARCHAR(50) PRIMARY KEY, v VARCHAR(255))`);
  await q(`CREATE TABLE IF NOT EXISTS leaders (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q(`CREATE TABLE IF NOT EXISTS members (id INT AUTO_INCREMENT PRIMARY KEY, member_id VARCHAR(20), name VARCHAR(100), phone VARCHAR(20), type VARCHAR(10),
    department VARCHAR(255), birthday_day TINYINT, birthday_month TINYINT, location VARCHAR(255), leader_id INT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q(`CREATE TABLE IF NOT EXISTS attendance (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100), phone VARCHAR(20), type VARCHAR(10), department VARCHAR(255),
    birthday_day TINYINT, birthday_month TINYINT, location VARCHAR(255), date DATE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, member_id VARCHAR(20))`);

  for (const [c, d] of [['member_id', 'VARCHAR(20) NULL'], ['birthday_day', 'TINYINT NULL'], ['birthday_month', 'TINYINT NULL'], ['location', 'VARCHAR(255) NULL'],
    ['department', 'VARCHAR(255) NULL'], ['leader_id', 'INT NULL'], ['created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'],
    ['visitor_id', 'VARCHAR(20) NULL'], ['public_code', 'VARCHAR(32) NULL'], ['gender', 'VARCHAR(10) NULL'], ['birth_year', 'INT NULL'],
    ['status', "VARCHAR(12) NOT NULL DEFAULT 'active'"], ['first_visit_date', 'DATE NULL'], ['membership_date', 'DATE NULL'],
    ['converted_at', 'DATETIME NULL'], ['conversion_source', 'VARCHAR(10) NULL'], ['converted_by', 'INT NULL'], ['family_id', 'INT NULL']]) {
    await addColumn('members', c, d);
  }
  for (const [c, d] of [['birthday_day', 'TINYINT NULL'], ['birthday_month', 'TINYINT NULL'], ['location', 'VARCHAR(255) NULL'], ['member_id', 'VARCHAR(20) NULL'],
    ['person_id', 'INT NULL'], ['service_id', 'INT NULL'], ['method', 'VARCHAR(12) NULL'], ['recorded_by', 'INT NULL'],
    ['voided_at', 'DATETIME NULL'], ['voided_by', 'INT NULL'], ['void_reason', 'VARCHAR(255) NULL']]) {
    await addColumn('attendance', c, d);
  }

  // Old rules that would block the new features:
  //  - "one attendance per phone per DATE" (a person may attend two services in a day)
  //  - "one person per phone number" (families share phones; staff now resolve conflicts)
  for (const i of await indexes('attendance')) {
    if (i.unique && i.name !== 'PRIMARY' && i.cols.includes('date')) await q(`ALTER TABLE attendance DROP INDEX \`${i.name}\``);
  }
  for (const i of await indexes('members')) {
    if (i.unique && i.cols.length === 1 && i.cols[0] === 'phone') await q(`ALTER TABLE members DROP INDEX \`${i.name}\``);
  }
  for (const t of ['members', 'attendance']) {
    const c = await column(t, 'phone');
    if (c.nullable === 'NO') await q(`ALTER TABLE ${t} MODIFY phone ${c.type} NULL`);
  }

  await q(`CREATE TABLE IF NOT EXISTS users (id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(60) NOT NULL UNIQUE, name VARCHAR(100) NOT NULL,
    password_hash VARCHAR(200) NOT NULL, role VARCHAR(10) NOT NULL, leader_id INT NULL, active TINYINT NOT NULL DEFAULT 1, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q(`CREATE TABLE IF NOT EXISTS sessions (token_hash CHAR(64) PRIMARY KEY, user_id INT NOT NULL, expires_at DATETIME NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS departments (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL UNIQUE)`);
  await q(`CREATE TABLE IF NOT EXISTS families (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`);
  await q(`CREATE TABLE IF NOT EXISTS schedules (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(120) NOT NULL, weekday TINYINT NOT NULL,
    start_time VARCHAR(5) NULL, expected VARCHAR(12) NOT NULL DEFAULT 'all', departments VARCHAR(255) NULL, active TINYINT NOT NULL DEFAULT 1)`);
  await q(`CREATE TABLE IF NOT EXISTS services (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(120) NOT NULL, service_date DATE NOT NULL, start_time VARCHAR(5) NULL,
    expected VARCHAR(12) NOT NULL DEFAULT 'none', departments VARCHAR(255) NULL, status VARCHAR(10) NOT NULL DEFAULT 'scheduled',
    schedule_id INT NULL, legacy TINYINT NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q(`CREATE TABLE IF NOT EXISTS followups (id INT AUTO_INCREMENT PRIMARY KEY, person_id INT NOT NULL, kind VARCHAR(10) NOT NULL, status VARCHAR(12) NOT NULL,
    notes TEXT NULL, user_id INT NULL, user_name VARCHAR(100) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY idx_followups_person (person_id))`);
  await q(`CREATE TABLE IF NOT EXISTS audit_log (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NULL, username VARCHAR(60), action VARCHAR(50) NOT NULL,
    entity VARCHAR(30), entity_id VARCHAR(30), details TEXT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, KEY idx_audit_entity (entity, entity_id))`);

  await addIndex('members', 'idx_members_leader_id', 'leader_id');
  await addIndex('members', 'idx_members_phone', 'phone');
  await addIndex('members', 'uq_members_member_id', 'member_id', true);
  await addIndex('members', 'uq_members_visitor_id', 'visitor_id', true);
  await addIndex('members', 'uq_members_public_code', 'public_code', true);
  // The database itself refuses a second attendance for the same person at the same service.
  await addIndex('attendance', 'uq_attendance_person_service', 'person_id, service_id', true);
  await addIndex('attendance', 'idx_attendance_service', 'service_id');
  await addIndex('attendance', 'idx_attendance_date', 'date');
  await addIndex('services', 'idx_services_date', 'service_date');
  await addIndex('services', 'uq_services_schedule_date', 'schedule_id, service_date', true);
}

async function seed() {
  if (!(await q('SELECT COUNT(*) AS c FROM leaders'))[0].c) {
    await q('INSERT IGNORE INTO leaders (name) VALUES ?', [DEFAULT_LEADERS.map((n) => [n])]);
  }
  // One-time link of existing members to leaders from Dcn.xlsx (only fills empty values).
  if (!(await hasTable('leader_roster_import'))) {
    await q(roster.createRosterTable);
    await q(roster.insertRoster);
    for (const stmt of roster.linkStatements) await q(stmt);
  }
  const used = (await q('SELECT DISTINCT department FROM members WHERE department IS NOT NULL')).flatMap((r) => deptList(r.department));
  const names = [...new Set([...DEFAULT_DEPARTMENTS, ...used])];
  await q('INSERT IGNORE INTO departments (name) VALUES ?', [names.map((n) => [n])]);
  if (!(await q("SELECT 1 FROM app_meta WHERE k = 'schedules_seeded'")).length) {
    await q('INSERT INTO schedules (name, weekday, expected) VALUES ?', [[['Sunday Feast Service', 0, 'all'], ['Thursday In His Presence Service', 4, 'all']]]);
    await q("INSERT INTO app_meta (k, v) VALUES ('schedules_seeded', '1')");
  }
}

async function upgradeData(report) {
  for (const m of await q('SELECT id, type, member_id, visitor_id, public_code, created_at, first_visit_date, membership_date FROM members')) {
    const set = {};
    const day = m.created_at ? String(m.created_at).slice(0, 10) : null;
    if (!m.public_code) set.public_code = randomCode();
    if (m.type !== 'visitor') {
      if (m.type !== 'member') set.type = 'member';
      if (!m.member_id) set.member_id = memberCode(m.id);
      if (!m.membership_date && day) set.membership_date = day;
    } else {
      if (!m.visitor_id) set.visitor_id = visitorCode(m.id);
      if (!m.first_visit_date && day) set.first_visit_date = day;
    }
    if (Object.keys(set).length) await q('UPDATE members SET ? WHERE id = ?', [set, m.id]);
  }

  // Turn each date that already has attendance into a service, and link every old row to it.
  const dates = await q("SELECT DISTINCT date AS d FROM attendance WHERE service_id IS NULL AND date IS NOT NULL ORDER BY date");
  if (!dates.length) return;
  const members = await q('SELECT id, name, phone FROM members');
  const byPhone = new Map();
  members.forEach((m) => phoneVariants(m.phone).forEach((p) => { if (!byPhone.has(p)) byPhone.set(p, []); if (!byPhone.get(p).includes(m)) byPhone.get(p).push(m); }));
  for (const { d } of dates) {
    await tx(async (c) => {
      let [svc] = await q('SELECT id FROM services WHERE service_date = ? AND legacy = 1', [d], c);
      if (!svc) {
        const r = await q("INSERT INTO services (name, service_date, expected, legacy) VALUES (?,?, 'all', 1)", [`${DAYS[weekday(d)]} Service (before upgrade)`, d], c);
        svc = { id: r.insertId };
        report.servicesCreated++;
      }
      const taken = new Set((await q('SELECT person_id FROM attendance WHERE service_id = ? AND person_id IS NOT NULL', [svc.id], c)).map((r) => r.person_id));
      for (const a of await q('SELECT id, name, phone FROM attendance WHERE date = ? AND service_id IS NULL ORDER BY id', [d], c)) {
        const matches = byPhone.get(String(a.phone || '').replace(/\s+/g, '')) || [];
        const person = matches.find((m) => sameName(m.name, a.name)) || matches[0];
        if (person && taken.has(person.id)) {
          await q("UPDATE attendance SET service_id = ?, method = 'legacy', voided_at = UTC_TIMESTAMP(), void_reason = 'Duplicate found during upgrade' WHERE id = ?", [svc.id, a.id], c);
          report.duplicates++;
        } else {
          if (person) taken.add(person.id); else report.unlinked++;
          await q("UPDATE attendance SET service_id = ?, person_id = ?, method = 'legacy' WHERE id = ?", [svc.id, person?.id || null, a.id], c);
          report.linked++;
        }
      }
    });
  }
  // First visit = earliest attendance, where that is older than the registration date
  await q(`UPDATE members m JOIN (SELECT person_id, MIN(date) AS d FROM attendance WHERE person_id IS NOT NULL AND voided_at IS NULL GROUP BY person_id) x
    ON x.person_id = m.id SET m.first_visit_date = x.d WHERE m.first_visit_date IS NULL OR m.first_visit_date > x.d`);
}

async function migrate() {
  const report = { servicesCreated: 0, linked: 0, unlinked: 0, duplicates: 0, converted: 0 };
  await tables();
  await seed();
  await upgradeData(report);
  // Apply the four-attendance rule to visitors who had already reached it.
  const { evaluateConversion } = require('./people');
  for (const v of await q("SELECT id FROM members WHERE type = 'visitor'")) {
    if (await tx((c) => evaluateConversion(v.id, c))) report.converted++;
  }
  await q("INSERT INTO app_meta (k, v) VALUES ('schema_version', ?) ON DUPLICATE KEY UPDATE v = VALUES(v)", [SCHEMA_VERSION]);
  await audit(null, 'database.migrated', 'system', null, report);
  return report;
}

module.exports = { migrate, isMigrated };
