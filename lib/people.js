// Registration, check-in and visitor-to-member conversion. All rules live here, on the server.
const { q, tx, pool } = require('../db');
const U = require('./util');
const { AppError, today, audit } = U;

const CONVERT_AFTER = 4;

const PERSON_SQL = `SELECT m.*, l.name AS leader, f.name AS family FROM members m
  LEFT JOIN leaders l ON l.id = m.leader_id LEFT JOIN families f ON f.id = m.family_id`;

async function getPerson(id, conn) {
  const [p] = await q(PERSON_SQL + ' WHERE m.id = ?', [id], conn);
  return p || null;
}
const findByPhone = async (phone, conn) => {
  const v = U.phoneVariants(phone);
  return v.length ? q(PERSON_SQL + " WHERE REPLACE(m.phone, ' ', '') IN (?) ORDER BY m.id", [v], conn) : [];
};

// Qualifying attendances = different, non-cancelled services with a record that was not voided.
async function qualifyingCount(personId, conn) {
  const [r] = await q(`SELECT COUNT(DISTINCT a.service_id) AS c FROM attendance a JOIN services s ON s.id = a.service_id
    WHERE a.person_id = ? AND a.voided_at IS NULL AND s.status <> 'cancelled'`, [personId], conn);
  return r.c;
}

async function makeMember(person, { source, user }, conn) {
  await q(`UPDATE members SET type = 'member', member_id = COALESCE(member_id, ?), membership_date = ?, converted_at = UTC_TIMESTAMP(),
    conversion_source = ?, converted_by = ?, status = 'active' WHERE id = ? AND type = 'visitor'`,
    [U.memberCode(person.id), today(), source, user?.id || null, person.id], conn);
  await audit(user, `visitor.converted.${source}`, 'person', person.id, { name: person.name }, conn);
}

// Must run inside a transaction. Returns true when the visitor was converted now.
async function evaluateConversion(personId, conn) {
  const [p] = await q('SELECT id, name, type FROM members WHERE id = ? FOR UPDATE', [personId], conn);
  if (!p || p.type !== 'visitor') return false;
  if ((await qualifyingCount(personId, conn)) < CONVERT_AFTER) return false;
  await makeMember(p, { source: 'automatic' }, conn);
  return true;
}

async function checkIn({ personId, serviceId, method, user }) {
  return tx(async (c) => {
    const [p] = await q('SELECT * FROM members WHERE id = ? FOR UPDATE', [personId], c);
    if (!p) throw new AppError('That person was not found', 404);
    if (p.status === 'archived') throw new AppError(`${p.name} is archived. An administrator must restore them first.`);
    const [s] = await q('SELECT * FROM services WHERE id = ? FOR UPDATE', [serviceId], c);
    if (!s) throw new AppError('Please choose a service', 404);
    if (s.status === 'cancelled') throw new AppError('That service was cancelled');
    if (s.service_date > today()) throw new AppError('That service has not started yet');

    const [existing] = await q('SELECT id, voided_at FROM attendance WHERE person_id = ? AND service_id = ?', [p.id, s.id], c);
    let already = false;
    if (existing && !existing.voided_at) {
      already = true;
    } else if (existing) {
      await q('UPDATE attendance SET voided_at = NULL, voided_by = NULL, void_reason = NULL, method = ?, recorded_by = ? WHERE id = ?', [method, user?.id || null, existing.id], c);
      await audit(user, 'attendance.restored', 'attendance', existing.id, { name: p.name, service: s.name }, c);
    } else {
      await q(`INSERT INTO attendance (name, phone, type, department, birthday_day, birthday_month, location, date, person_id, service_id, method, recorded_by, member_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [p.name, p.phone, p.type, p.department, p.birthday_day, p.birthday_month, p.location, s.service_date, p.id, s.id, method, user?.id || null, p.member_id], c);
      if (method === 'correction') await audit(user, 'attendance.added', 'person', p.id, { name: p.name, service: s.name, date: s.service_date }, c);
    }
    if (!p.first_visit_date || p.first_visit_date > s.service_date) await q('UPDATE members SET first_visit_date = ? WHERE id = ?', [s.service_date, p.id], c);
    const converted = already ? false : await evaluateConversion(p.id, c);
    const person = await getPerson(p.id, c);
    return { already, converted, count: await qualifyingCount(p.id, c), person, service: { id: s.id, name: s.name, date: s.service_date } };
  });
}

// Cleans and validates the profile fields that came from a form. Only fields present are returned.
async function profileFields(body, conn) {
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (has('name')) {
    const n = U.clean(body.name, 100);
    if (!U.validName(n)) throw new AppError('Please enter a valid name (letters only)');
    out.name = n;
  }
  if (has('phone')) {
    const raw = U.clean(body.phone, 20);
    if (raw && !U.validPhone(raw)) throw new AppError('Please enter a valid Ghana phone number e.g. 0244123456');
    out.phone = raw ? U.normalPhone(raw) : null;
  }
  if (has('gender')) out.gender = ['Male', 'Female'].includes(body.gender) ? body.gender : null;
  const range = (k, col, min, max, label) => {
    if (!has(k)) return;
    if (body[k] === null || body[k] === '') { out[col] = null; return; }
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < min || n > max) throw new AppError(`Please enter a valid ${label}`);
    out[col] = n;
  };
  range('birthdayDay', 'birthday_day', 1, 31, 'birthday');
  range('birthdayMonth', 'birthday_month', 1, 12, 'birthday');
  range('birthYear', 'birth_year', 1900, Number(today().slice(0, 4)), 'year of birth');
  if (has('location')) out.location = U.clean(body.location) || null;
  if (has('departments')) out.department = await U.cleanDepartments(body.departments, conn);
  if (has('leaderId')) {
    const id = U.int(body.leaderId);
    if (id && !(await q('SELECT 1 FROM leaders WHERE id = ?', [id], conn)).length) throw new AppError('Selected leader was not found');
    out.leader_id = id;
  }
  return out;
}

// One registration at a time, so two quick taps cannot create the same person twice.
async function withRegistrationLock(fn) {
  const conn = await pool.getConnection();
  try {
    const [r] = await q("SELECT GET_LOCK('dgw_register', 10) AS ok", [], conn);
    if (!r.ok) throw new AppError('The system is busy, please try again');
    try { return await fn(conn); } finally { await q("SELECT RELEASE_LOCK('dgw_register')", [], conn); }
  } finally { conn.release(); }
}

// Returns {person, existing}. Possible duplicates raise a 409 so a person can decide - never auto-merged.
async function register(body, { user, forceNew } = {}) {
  return withRegistrationLock(async (conn) => {
    const f = await profileFields(body, conn);
    if (!f.name) throw new AppError('Please enter their name');
    const type = body.type === 'member' ? 'member' : 'visitor';
    const matches = f.phone ? await findByPhone(f.phone, conn) : await q(PERSON_SQL + ' WHERE LOWER(m.name) = LOWER(?)', [f.name], conn);
    const exact = f.phone ? matches.find((m) => U.sameName(m.name, f.name)) : null;
    if (exact) return { person: exact, existing: true };
    if (matches.length && !forceNew) {
      throw new AppError(f.phone ? `This phone number is already registered to ${matches.map((m) => m.name).join(', ')}.` : `Someone named ${f.name} is already registered.`,
        409, { conflict: true, candidates: matches.map((m) => ({ id: m.id, name: m.name, phone: m.phone, type: m.type, leader: m.leader, location: m.location })) });
    }
    const row = { ...f, type, department: type === 'member' ? f.department || '' : '', public_code: U.randomCode() };
    const res = await q('INSERT INTO members SET ?', [row], conn);
    const id = res.insertId;
    await q('UPDATE members SET ? WHERE id = ?', [type === 'member'
      ? { member_id: U.memberCode(id), membership_date: today() }
      : { visitor_id: U.visitorCode(id), first_visit_date: today() }, id], conn);
    await audit(user, `person.registered.${type}`, 'person', id, { name: f.name, sharedPhone: !!(forceNew && matches.length) || undefined }, conn);
    return { person: await getPerson(id, conn), existing: false };
  });
}

async function manualConvert(personId, body, user) {
  return tx(async (c) => {
    const [p] = await q('SELECT * FROM members WHERE id = ? FOR UPDATE', [personId], c);
    if (!p) throw new AppError('Visitor not found', 404);
    if (p.type !== 'visitor') throw new AppError(`${p.name} is already a member (${p.member_id}).`);
    const f = await profileFields({ leaderId: body.leaderId || p.leader_id, departments: body.departments || [] }, c);
    await q('UPDATE members SET leader_id = ?, department = ? WHERE id = ?', [f.leader_id, f.department, p.id], c);
    await makeMember(p, { source: 'manual', user }, c);
    return getPerson(p.id, c);
  });
}

module.exports = { CONVERT_AFTER, PERSON_SQL, getPerson, findByPhone, qualifyingCount, evaluateConversion, checkIn, register, manualConvert, profileFields };
