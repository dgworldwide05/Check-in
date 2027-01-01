const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const cron = require('node-cron');
const { q, tx } = require('./db');
const { sendBirthdayEmailIfAny } = require('./mailer');
const U = require('./lib/util');
const A = require('./lib/auth');
const P = require('./lib/people');
const I = require('./lib/insights');
const S = require('./lib/services');
const R = require('./lib/reports');
const { dump } = require('./lib/backup');
const { migrate, isMigrated } = require('./lib/schema');

const { AppError, handle, int, clean, audit, today } = U;
const ADMIN = A.need('admin');
const STAFF = A.need('admin', 'officer');
const ANY = A.need();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  // Refuse changes sent from another website
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin) {
    let host = null;
    try { host = new URL(origin).host; } catch (e) { /* invalid origin */ }
    if (host !== req.get('host')) return res.status(403).json({ success: false, message: 'Request blocked' });
  }
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));
const vendor = { 'chart.js': ['chart.js', 'dist/chart.umd.js'], 'jsqr.js': ['jsqr', 'dist/jsQR.js'] };
app.get('/vendor/:file', (req, res, next) => {
  const v = vendor[req.params.file];
  if (!v) return next();
  res.sendFile(path.join(__dirname, 'node_modules', v[0], v[1]));
});
app.get('/', (req, res) => res.redirect('/home.html'));
app.use(A.loadUser);
// Whole-church totals need the full history, so they are kept briefly and cleared on every change.
const totalsCache = new Map();
app.use((req, res, next) => { if (req.method !== 'GET') res.on('finish', () => totalsCache.clear()); next(); });
async function overallTotals(user) {
  const key = user.role === 'leader' ? 'leader:' + user.leader_id : 'all';
  const hit = totalsCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit.value;
  const value = I.totals(await I.load(user));
  totalsCache.set(key, { at: Date.now(), value });
  return value;
}

// ---------------- Sign in ----------------
app.post('/api/login', A.limiter(8, 15 * 60e3, 'Too many attempts. Please wait 15 minutes.'), handle(async (req, res) => ({
  success: true, user: await A.login(req, res, req.body.username, req.body.password)
})));
app.post('/api/logout', handle(async (req, res) => { await A.logout(req, res); return { success: true }; }));
app.get('/api/me', ANY, (req, res) => res.json({ success: true, user: req.user }));
app.post('/api/me/password', ANY, handle(async (req) => {
  const [u] = await q('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!(await A.checkPassword(req.body.current, u.password_hash))) throw new AppError('Your current password is wrong');
  await q('UPDATE users SET password_hash = ? WHERE id = ?', [await A.hashPassword(req.body.password), req.user.id]);
  await audit(req.user, 'user.password_changed', 'user', req.user.id);
  return { success: true, message: 'Password changed.' };
}));

// ---------------- Public self check-in (checkin.html) ----------------
// Many phones share the church Wi-Fi address, so this is generous.
const publicLimit = A.limiter(600, 10 * 60e3, 'Too many requests from this network. Please ask an usher to check you in.');
const setting = async (k, fallback) => (await q('SELECT v FROM app_meta WHERE k = ?', [k]))[0]?.v ?? fallback;

app.get('/public/info', handle(async () => ({
  services: (await S.todaysServices()).map((s) => ({ id: s.id, name: s.name, time: s.start_time })),
  departments: (await q('SELECT name FROM departments ORDER BY id')).map((d) => d.name),
  allowMember: (await setting('public_allow_member', '1')) === '1'
})));

async function pickService(wanted) {
  const open = await S.todaysServices();
  if (!open.length) throw new AppError('No service is open for check-in today. Please see an usher.');
  const id = int(wanted);
  if (!id && open.length === 1) return open[0];
  const s = open.find((x) => x.id === id);
  if (!s) throw new AppError('Please choose which service you are attending', 400, { chooseService: open.map((x) => ({ id: x.id, name: x.name })) });
  return s;
}
// What the person sees about themselves after checking in. No other private details are shown publicly.
async function thisMonth(personId) {
  const [r] = await q(`SELECT COUNT(DISTINCT a.service_id) AS c FROM attendance a JOIN services s ON s.id = a.service_id
    WHERE a.person_id = ? AND a.voided_at IS NULL AND s.status <> 'cancelled' AND a.date >= ?`, [personId, today().slice(0, 8) + '01']);
  return r.c;
}
const publicResult = async (r, extra) => ({
  count: r.count, monthCount: await thisMonth(r.person.id), type: r.person.type, convertAfter: P.CONVERT_AFTER,
  memberId: r.person.type === 'member' ? r.person.member_id : r.person.visitor_id,
  success: true, name: r.person.name, leader: r.person.leader || null, service: r.service.name,
  alreadyCheckedIn: r.already, converted: r.converted, code: r.person.public_code,
  message: r.already ? 'You are already checked in for this service!' : 'Checked in successfully!', ...extra
});

app.post('/checkin', publicLimit, handle(async (req) => {
  const service = await pickService(req.body.serviceId);
  const b = req.body;
  if (!clean(b.name) || !clean(b.phone)) throw new AppError('Name and phone number are required');
  if (!clean(b.location)) throw new AppError('Please tell us where you stay');
  const allowMember = (await setting('public_allow_member', '1')) === '1';
  let result;
  try {
    result = await P.register({
      name: b.name, phone: b.phone, type: allowMember ? b.type : 'visitor', location: b.location, departments: b.departments || [],
      birthdayDay: b.birthdayDay, birthdayMonth: b.birthdayMonth, gender: b.gender, birthYear: b.birthYear
    });
  } catch (e) {
    if (e.status === 409) throw new AppError('This phone number is registered to someone else. Please ask an usher to register you.', 409);
    throw e;
  }
  const r = await P.checkIn({ personId: result.person.id, serviceId: service.id, method: 'self' });
  return publicResult(r, { alreadyRegistered: result.existing });
}));

app.post('/checkin/id', publicLimit, handle(async (req) => {
  const code = clean(req.body.code, 40);
  let matches = code ? await q(P.PERSON_SQL + ' WHERE m.public_code = ?', [code]) : await P.findByPhone(req.body.phone);
  if (!code && !clean(req.body.phone)) throw new AppError('Please enter your phone number');
  matches = matches.filter((m) => m.status !== 'archived');
  if (!matches.length) throw new AppError('Phone number not found. Please sign up first.', 404);
  let person = matches.find((m) => m.id === int(req.body.personId));
  if (!person && matches.length === 1) person = matches[0];
  if (!person) return { success: false, choosePerson: matches.map((m) => ({ id: m.id, name: m.name })), message: 'Who are you?' };
  const service = await pickService(req.body.serviceId);
  return publicResult(await P.checkIn({ personId: person.id, serviceId: service.id, method: code ? 'qr' : 'self' }));
}));

// Personal QR image. The code is random, so it cannot be guessed from a phone number.
app.get('/qr/:code.png', handle(async (req, res) => {
  if (!/^[a-f0-9]{24}$/.test(req.params.code)) throw new AppError('Not found', 404);
  res.type('png').send(await QRCode.toBuffer('DGW:' + req.params.code, { width: 300, margin: 1 }));
}));
// QR code that opens the check-in page
app.get('/qrcode', handle(async (req) => {
  const url = `${req.protocol}://${req.get('host')}/checkin.html`;
  return { qr: await QRCode.toDataURL(url), url };
}));

// ---------------- Staff check-in ----------------
app.get('/api/lookup', STAFF, handle(async (req) => {
  const s = clean(req.query.q, 60).toLowerCase();
  if (s.length < 2) return [];
  const like = '%' + s.replace(/[\\%_]/g, '\\$&') + '%';
  const phone = U.normalPhone(s);
  const rows = await q(P.PERSON_SQL + ` WHERE m.status <> 'archived' AND (LOWER(m.name) LIKE ? OR m.phone LIKE ? OR LOWER(m.member_id) LIKE ? OR LOWER(m.visitor_id) LIKE ?) ORDER BY m.name LIMIT 20`,
    [like, /^0\d+$/.test(phone) ? '%' + phone + '%' : like, like, like]);
  return rows.map((p) => ({ id: p.id, name: p.name, phone: p.phone, type: p.type, code: p.type === 'member' ? p.member_id : p.visitor_id, leader: p.leader, department: p.department }));
}));
const staffResult = (r) => ({
  success: true, already: r.already, converted: r.converted, count: r.count, service: r.service,
  person: { id: r.person.id, name: r.person.name, type: r.person.type, code: r.person.type === 'member' ? r.person.member_id : r.person.visitor_id, memberId: r.person.member_id, leader: r.person.leader, department: r.person.department },
  message: r.already ? `${r.person.name} is already checked in for ${r.service.name}.`
    : r.converted ? `${r.person.name} checked in and is now a MEMBER (${r.person.member_id})!` : `${r.person.name} checked in!`
});
app.post('/api/checkin', STAFF, handle(async (req) => staffResult(
  await P.checkIn({ personId: int(req.body.personId), serviceId: int(req.body.serviceId), method: 'manual', user: req.user }))));
app.post('/api/checkin/scan', STAFF, handle(async (req) => {
  const id = await findByCode(req.body.code);
  const r = staffResult(await P.checkIn({ personId: id, serviceId: int(req.body.serviceId), method: 'qr', user: req.user }));
  return { ...r, card: await personCard(id) };
}));
// Everything staff need to know about one person, for the scan screen
const findByCode = async (raw) => {
  const m = String(raw || '').trim().match(/^(?:DGW:)?([a-f0-9]{24}|DGW-[MV]-\d+)$/i);
  if (!m) throw new AppError('That is not a Dwellers Gold member or visitor code');
  const [p] = await q('SELECT id FROM members WHERE public_code = ? OR member_id = ? OR visitor_id = ?', [m[1], m[1], m[1]]);
  if (!p) throw new AppError('No person matches that code', 404);
  return p.id;
};
async function personCard(id) {
  const p = await P.getPerson(id);
  const [a] = await q(`SELECT MAX(a.date) AS last FROM attendance a JOIN services s ON s.id = a.service_id
    WHERE a.person_id = ? AND a.voided_at IS NULL AND s.status <> 'cancelled'`, [id]);
  return {
    id: p.id, name: p.name, type: p.type, status: p.status, code: p.type === 'member' ? p.member_id : p.visitor_id, phone: p.phone,
    leader: p.leader, department: p.department, location: p.location, gender: p.gender, family: p.family,
    birthdayDay: p.birthday_day, birthdayMonth: p.birthday_month, joined: p.membership_date || p.first_visit_date,
    count: await P.qualifyingCount(id), monthCount: await thisMonth(id), lastAttendance: a.last
  };
}
app.post('/api/scan-info', STAFF, handle(async (req) => ({ success: true, card: await personCard(await findByCode(req.body.code)) })));

// Register from the staff side, optionally checking the person in at the same time
app.post('/api/people', STAFF, handle(async (req) => {
  const b = { ...req.body };
  const result = await P.register(b, { user: req.user, forceNew: !!b.forceNew });
  if (int(b.serviceId)) {
    const r = await P.checkIn({ personId: result.person.id, serviceId: int(b.serviceId), method: 'manual', user: req.user });
    return { ...staffResult(r), existing: result.existing };
  }
  return { success: true, existing: result.existing, person: { id: result.person.id, name: result.person.name, leader: result.person.leader },
    message: result.existing ? `${result.person.name} is already registered.` : `${result.person.name} added.` };
}));

// ---------------- People ----------------
const viewable = async (req, id) => {
  const p = await P.getPerson(id);
  // Leaders get the same answer for "not yours" and "does not exist"
  if (req.user.role === 'leader' && (!p || p.leader_id !== req.user.leader_id)) throw new AppError('You do not have access to that person', 403);
  if (!p) throw new AppError('Person not found', 404);
  return p;
};

app.get('/members', A.need('admin', 'leader'), handle(async (req) => {
  const ctx = await I.load(req.user);
  return ctx.people.map((p) => I.view(ctx, p));
}));
app.get('/api/people/:id', A.need('admin', 'leader'), handle(async (req) => {
  const p = await viewable(req, int(req.params.id));
  const ctx = await I.load(req.user);
  const history = await q(`SELECT a.id, a.type, a.method, a.created_at, a.voided_at, a.void_reason, a.date, s.name AS service, s.status AS serviceStatus
    FROM attendance a LEFT JOIN services s ON s.id = a.service_id WHERE a.person_id = ? ${req.user.role === 'admin' ? '' : 'AND a.voided_at IS NULL'} ORDER BY a.date DESC, a.id DESC`, [p.id]);
  const followups = await q('SELECT kind, status, notes, user_name, created_at FROM followups WHERE person_id = ? ORDER BY id DESC', [p.id]);
  const log = req.user.role === 'admin' ? await q("SELECT action, username, details, created_at FROM audit_log WHERE entity = 'person' AND entity_id = ? ORDER BY id DESC", [String(p.id)]) : [];
  const family = p.family_id ? await q(`SELECT id, name, type FROM members WHERE family_id = ? AND id <> ? ${req.user.role === 'leader' ? 'AND leader_id = ?' : ''}`, [p.family_id, p.id, req.user.leader_id]) : [];
  return { success: true, person: I.view(ctx, p), history, followups, audit: log, familyMembers: family, code: p.public_code };
}));
app.put('/api/people/:id', ADMIN, handle(async (req) => {
  const p = await viewable(req, int(req.params.id));
  await tx(async (c) => {
    const body = { ...req.body };
    // Older records are only re-validated when the name or phone is actually changed
    if (body.name === p.name) delete body.name;
    if (body.phone === (p.phone || '')) delete body.phone;
    const f = await P.profileFields(body, c);
    if (req.body.status !== undefined) {
      if (!['active', 'inactive', 'transferred', 'archived'].includes(req.body.status)) throw new AppError('Unknown status');
      f.status = req.body.status;
    }
    if (req.body.family !== undefined) {
      const name = clean(req.body.family, 100);
      if (name) {
        await q('INSERT IGNORE INTO families (name) VALUES (?)', [name], c);
        f.family_id = (await q('SELECT id FROM families WHERE name = ?', [name], c))[0].id;
      } else f.family_id = null;
    }
    const changes = {};
    for (const [k, v] of Object.entries(f)) if (String(p[k] ?? '') !== String(v ?? '')) changes[k] = [p[k], v];
    if (!Object.keys(changes).length) return;
    await q('UPDATE members SET ? WHERE id = ?', [f, p.id], c);
    await audit(req.user, 'person.updated', 'person', p.id, changes, c);
  });
  return { success: true, message: 'Saved.' };
}));
app.post('/members', ADMIN, handle(async (req) => {
  const b = req.body;
  const phone = clean(b.phone);
  if (!phone) throw new AppError('Please enter a phone number');
  const matches = await P.findByPhone(phone);
  if (matches.length === 1 && (!clean(b.name) || U.sameName(matches[0].name, b.name))) {
    const m = matches[0];
    const leaderId = int(b.leaderId);
    if (m.leader) throw new AppError(`${m.name} already has a leader (${m.leader}). To change it, use Change on the All Members page.`);
    if (!leaderId) throw new AppError(`${m.name} is already registered. Choose a leader to assign them.`);
    const [l] = await q('SELECT name FROM leaders WHERE id = ?', [leaderId]);
    if (!l) throw new AppError('Selected leader was not found');
    await q('UPDATE members SET leader_id = ? WHERE id = ? AND leader_id IS NULL', [leaderId, m.id]);
    await audit(req.user, 'person.leader_assigned', 'person', m.id, { leader: l.name });
    return { success: true, message: `${m.name} was already registered - now assigned to ${l.name}.` };
  }
  if (b.type !== 'visitor' && !int(b.leaderId)) throw new AppError('Please choose a leader');
  const { person } = await P.register(b, { user: req.user, forceNew: !!b.forceNew });
  return { success: true, message: person.leader ? `${person.name} added under ${person.leader}.` : `${person.name} added.` };
}));
app.put('/members/:id/leader', ADMIN, handle(async (req) => {
  const [l] = await q('SELECT id, name FROM leaders WHERE id = ?', [int(req.body.leaderId)]);
  if (!l) throw new AppError('Please choose a leader');
  const p = await viewable(req, int(req.params.id));
  await q('UPDATE members SET leader_id = ? WHERE id = ?', [l.id, p.id]);
  await audit(req.user, 'person.leader_changed', 'person', p.id, { from: p.leader, to: l.name });
  return { success: true, leader: l.name, message: `Leader changed to ${l.name}.` };
}));
// "Delete" now archives: the record and its history are kept and can be restored.
app.delete('/members/:id', ADMIN, handle(async (req) => {
  const p = await viewable(req, int(req.params.id));
  await q("UPDATE members SET status = 'archived' WHERE id = ?", [p.id]);
  await audit(req.user, 'person.archived', 'person', p.id, { name: p.name });
  return { success: true, message: `${p.name} was archived.` };
}));
app.post('/api/people/:id/convert', ADMIN, handle(async (req) => {
  const p = await P.manualConvert(int(req.params.id), req.body, req.user);
  return { success: true, memberId: p.member_id, message: `${p.name} is now a member. Member ID: ${p.member_id}` };
}));

app.get('/api/cards', ADMIN, handle(() => q(`SELECT name, type, member_id AS memberId, visitor_id AS visitorId, public_code AS code
  FROM members WHERE status = 'active' AND type = 'member' ORDER BY name`)));

// ---------------- Follow-up ----------------
app.get('/api/followups', A.need('admin', 'leader'), handle(async (req) => {
  const ctx = await I.load(req.user);
  const all = ctx.people.map((p) => I.view(ctx, p));
  return {
    absentees: all.filter((p) => p.flag).sort((a, b) => b.missedStreak - a.missedStreak),
    visitors: all.filter((p) => p.type === 'visitor' && p.status === 'active').sort((a, b) => String(b.lastAttendance).localeCompare(String(a.lastAttendance)))
  };
}));
app.post('/api/people/:id/followups', A.need('admin', 'leader'), handle(async (req) => {
  const p = await viewable(req, int(req.params.id));
  const kind = ['call', 'message', 'visit', 'note'].includes(req.body.kind) ? req.body.kind : null;
  const status = ['pending', 'contacted', 'in_progress', 'resolved'].includes(req.body.status) ? req.body.status : null;
  if (!kind || !status) throw new AppError('Choose what was done and the status');
  await q('INSERT INTO followups (person_id, kind, status, notes, user_id, user_name) VALUES (?,?,?,?,?,?)',
    [p.id, kind, status, String(req.body.notes || '').trim().slice(0, 2000) || null, req.user.id, req.user.name]);
  return { success: true, message: 'Follow-up saved.' };
}));

// ---------------- Attendance ----------------
app.get('/attendance', ANY, handle(async (req) => {
  const date = U.isDate(req.query.date) ? req.query.date : today();
  const serviceId = int(req.query.serviceId);
  const params = [date];
  let where = "a.date = ? AND a.voided_at IS NULL AND (s.status IS NULL OR s.status <> 'cancelled')";
  if (serviceId) { where += ' AND a.service_id = ?'; params.push(serviceId); }
  if (req.user.role === 'leader') { where += ' AND m.leader_id = ?'; params.push(req.user.leader_id || -1); }
  return q(`SELECT a.id, a.person_id, a.name, a.phone, a.type, a.department, a.birthday_day, a.birthday_month, a.location, a.created_at, a.method,
      s.name AS service, l.name AS leader, m.member_id, m.visitor_id
    FROM attendance a LEFT JOIN services s ON s.id = a.service_id LEFT JOIN members m ON m.id = a.person_id LEFT JOIN leaders l ON l.id = m.leader_id
    WHERE ${where} ORDER BY a.id DESC`, params);
}));
app.get('/attendance/stats', ANY, handle(async (req) => {
  const date = U.isDate(req.query.date) ? req.query.date : today();
  const day = await I.daySummary(req.user, date, int(req.query.serviceId));
  // Attendance officers only get the day's three totals
  if (req.user.role === 'officer') return { total: day.total, members: day.members, visitors: day.visitors };
  return { ...day, overall: await overallTotals(req.user) };
}));
// Corrections: administrators can remove (with a reason) or add attendance. Both are audited.
app.post('/api/attendance/:id/void', ADMIN, handle(async (req) => {
  const reason = clean(req.body.reason);
  if (reason.length < 3) throw new AppError('Please give a reason for the correction');
  const [a] = await q('SELECT * FROM attendance WHERE id = ? AND voided_at IS NULL', [int(req.params.id)]);
  if (!a) throw new AppError('Attendance record not found', 404);
  await q('UPDATE attendance SET voided_at = UTC_TIMESTAMP(), voided_by = ?, void_reason = ? WHERE id = ?', [req.user.id, reason, a.id]);
  await audit(req.user, 'attendance.removed', 'attendance', a.id, { name: a.name, date: a.date, reason });
  if (a.person_id) await audit(req.user, 'attendance.removed', 'person', a.person_id, { date: a.date, reason });
  return { success: true, message: `Attendance removed for ${a.name}.` };
}));
app.post('/api/attendance', ADMIN, handle(async (req) => staffResult(
  await P.checkIn({ personId: int(req.body.personId), serviceId: int(req.body.serviceId), method: 'correction', user: req.user }))));

// ---------------- Services ----------------
const cleanService = async (b) => {
  const name = clean(b.name, 120);
  if (name.length < 2) throw new AppError('Please enter the service name');
  const expected = ['all', 'departments', 'none'].includes(b.expected) ? b.expected : 'none';
  const departments = expected === 'departments' ? U.deptList((b.departments || []).join(',')).join(', ') : null;
  if (expected === 'departments' && !departments) throw new AppError('Choose at least one department');
  const start = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.startTime || '') ? b.startTime : null;
  return { name, expected, departments, start_time: start };
};
app.get('/api/services', ANY, handle(async (req) => {
  await S.ensureToday();
  const date = U.isDate(req.query.date) ? req.query.date : null;
  return q(`SELECT s.id, s.name, s.service_date, s.start_time, s.expected, s.departments, s.status, s.legacy,
      (SELECT COUNT(*) FROM attendance a ${req.user.role === 'leader' ? 'JOIN members m ON m.id = a.person_id AND m.leader_id = ' + Number(req.user.leader_id || -1) : ''}
        WHERE a.service_id = s.id AND a.voided_at IS NULL) AS attendance
    FROM services s ${date ? 'WHERE s.service_date = ?' : ''} ORDER BY s.service_date DESC, s.start_time, s.id`, date ? [date] : []);
}));
app.post('/api/services', ADMIN, handle(async (req) => {
  const s = await cleanService(req.body);
  if (!U.isDate(req.body.date)) throw new AppError('Please choose the date');
  const repeat = Math.min(52, Math.max(1, int(req.body.repeatWeeks) || 1));
  for (let i = 0; i < repeat; i++) await q('INSERT INTO services SET ?', [{ ...s, service_date: U.addDays(req.body.date, i * 7) }]);
  await audit(req.user, 'service.created', 'service', null, { ...s, date: req.body.date, repeat });
  return { success: true, message: repeat > 1 ? `${repeat} weekly services created.` : 'Service created.' };
}));
app.put('/api/services/:id', ADMIN, handle(async (req) => {
  const id = int(req.params.id);
  const [old] = await q('SELECT * FROM services WHERE id = ?', [id]);
  if (!old) throw new AppError('Service not found', 404);
  const change = req.body.name !== undefined ? await cleanService(req.body) : {};
  if (req.body.status !== undefined) {
    if (!['scheduled', 'cancelled'].includes(req.body.status)) throw new AppError('Unknown status');
    change.status = req.body.status;
  }
  if (!Object.keys(change).length) return { success: true };
  await q('UPDATE services SET ? WHERE id = ?', [change, id]);
  await audit(req.user, 'service.updated', 'service', id, change);
  // Restoring a cancelled service can make visitors qualify
  if (change.status === 'scheduled') {
    for (const r of await q('SELECT DISTINCT person_id FROM attendance WHERE service_id = ? AND voided_at IS NULL AND person_id IS NOT NULL', [id])) {
      await tx((c) => P.evaluateConversion(r.person_id, c));
    }
  }
  return { success: true, message: change.status === 'cancelled' ? 'Service cancelled. It no longer counts.' : 'Saved.' };
}));
app.get('/api/schedules', ADMIN, handle(() => q('SELECT * FROM schedules ORDER BY weekday, start_time')));
app.post('/api/schedules', ADMIN, handle(async (req) => {
  const s = await cleanService(req.body);
  const wd = Number(req.body.weekday);
  if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw new AppError('Choose a day of the week');
  await q('INSERT INTO schedules SET ?', [{ ...s, weekday: wd }]);
  await audit(req.user, 'schedule.created', 'schedule', null, { ...s, weekday: wd });
  return { success: true, message: 'Weekly service added.' };
}));
app.put('/api/schedules/:id', ADMIN, handle(async (req) => {
  await q('UPDATE schedules SET active = ? WHERE id = ?', [req.body.active ? 1 : 0, int(req.params.id)]);
  await audit(req.user, 'schedule.updated', 'schedule', int(req.params.id), { active: !!req.body.active });
  return { success: true };
}));

// ---------------- Leaders, departments, users, settings ----------------
app.get('/leaders', ANY, handle((req) => q(`SELECT l.id, l.name, COUNT(m.id) AS members FROM leaders l
  LEFT JOIN members m ON m.leader_id = l.id AND m.type = 'member' AND m.status <> 'archived'
  ${req.user.role === 'leader' ? 'WHERE l.id = ' + Number(req.user.leader_id || -1) : ''} GROUP BY l.id, l.name ORDER BY l.id`)));
const leaderName = (v) => {
  const name = clean(v, 100);
  if (name.length < 2) throw new AppError("Please enter the leader's name");
  return name;
};
app.post('/leaders', ADMIN, handle(async (req) => {
  const name = leaderName(req.body.name);
  const [old] = await q('SELECT name FROM leaders WHERE LOWER(name) = LOWER(?)', [name]);
  if (old) throw new AppError(`${old.name} is already a leader.`);
  const r = await q('INSERT INTO leaders (name) VALUES (?)', [name]);
  await audit(req.user, 'leader.created', 'leader', r.insertId, { name });
  return { success: true, leader: { id: r.insertId, name }, message: `${name} added as a leader.` };
}));
app.put('/leaders/:id', ADMIN, handle(async (req) => {
  const name = leaderName(req.body.name);
  await q('UPDATE leaders SET name = ? WHERE id = ?', [name, int(req.params.id)]);
  await audit(req.user, 'leader.renamed', 'leader', int(req.params.id), { name });
  return { success: true, message: 'Leader renamed.' };
}));
app.get('/api/departments', ANY, handle(async () => (await q('SELECT name FROM departments ORDER BY id')).map((d) => d.name)));
app.post('/api/departments', ADMIN, handle(async (req) => {
  const name = clean(req.body.name, 80);
  if (name.length < 2 || name.includes(',') || name === 'None') throw new AppError('Please enter a valid department name');
  await q('INSERT IGNORE INTO departments (name) VALUES (?)', [name]);
  await audit(req.user, 'department.created', 'department', null, { name });
  return { success: true, message: `${name} added.` };
}));

app.get('/api/users', ADMIN, handle(() => q(`SELECT u.id, u.username, u.name, u.role, u.active, u.leader_id, l.name AS leader
  FROM users u LEFT JOIN leaders l ON l.id = u.leader_id ORDER BY u.username`)));
async function userFields(b) {
  if (!A.ROLES.includes(b.role)) throw new AppError('Choose a role');
  const name = clean(b.name, 100);
  if (name.length < 2) throw new AppError('Please enter their name');
  const leaderId = b.role === 'leader' ? int(b.leaderId) : null;
  if (b.role === 'leader' && !(await q('SELECT 1 FROM leaders WHERE id = ?', [leaderId])).length) throw new AppError('Choose which leader this account belongs to');
  return { name, role: b.role, leader_id: leaderId };
}
app.post('/api/users', ADMIN, handle(async (req) => {
  const username = clean(req.body.username, 60).toLowerCase();
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) throw new AppError('Username: 3 or more letters, numbers, dots or dashes');
  const f = await userFields(req.body);
  if ((await q('SELECT 1 FROM users WHERE username = ?', [username])).length) throw new AppError('That username is taken');
  const r = await q('INSERT INTO users SET ?', [{ ...f, username, password_hash: await A.hashPassword(req.body.password) }]);
  await audit(req.user, 'user.created', 'user', r.insertId, { username, role: f.role });
  return { success: true, message: `Account "${username}" created.` };
}));
app.put('/api/users/:id', ADMIN, handle(async (req) => {
  const id = int(req.params.id);
  const [u] = await q('SELECT * FROM users WHERE id = ?', [id]);
  if (!u) throw new AppError('Account not found', 404);
  const f = await userFields({ name: u.name, role: u.role, leaderId: u.leader_id, ...req.body });
  f.active = req.body.active === undefined ? u.active : req.body.active ? 1 : 0;
  if (id === req.user.id && (!f.active || f.role !== 'admin')) throw new AppError('You cannot remove your own administrator access');
  if (req.body.password) f.password_hash = await A.hashPassword(req.body.password);
  await q('UPDATE users SET ? WHERE id = ?', [f, id]);
  if (req.body.password || !f.active) await q('DELETE FROM sessions WHERE user_id = ?', [id]);
  await audit(req.user, 'user.updated', 'user', id, { role: f.role, active: f.active, passwordReset: !!req.body.password });
  return { success: true, message: 'Account updated.' };
}));
app.get('/api/settings', ADMIN, handle(async () => ({ publicAllowMember: (await setting('public_allow_member', '1')) === '1' })));
app.put('/api/settings', ADMIN, handle(async (req) => {
  await q("INSERT INTO app_meta (k, v) VALUES ('public_allow_member', ?) ON DUPLICATE KEY UPDATE v = VALUES(v)", [req.body.publicAllowMember ? '1' : '0']);
  await audit(req.user, 'settings.updated', 'system', null, req.body);
  return { success: true, message: 'Settings saved.' };
}));
app.get('/api/audit', ADMIN, handle(() => q('SELECT username, action, entity, entity_id, details, created_at FROM audit_log ORDER BY id DESC LIMIT 300')));
app.get('/api/backup', ADMIN, handle(async (req, res) => {
  await audit(req.user, 'database.backup_downloaded', 'system');
  res.setHeader('Content-Disposition', `attachment; filename="backup-${today()}.json"`);
  res.json(await dump());
}));

// ---------------- Visitors, analytics, reports ----------------
app.get('/api/visitors', A.need('admin', 'leader'), handle(async (req) => {
  const ctx = await I.load(req.user);
  return {
    summary: I.visitorSummary(ctx),
    visitors: ctx.people.filter((p) => p.type === 'visitor' && p.status !== 'archived').map((p) => I.view(ctx, p)),
    converted: ctx.people.filter((p) => p.conversion_source).map((p) => I.view(ctx, p))
  };
}));
app.get('/api/analytics', ADMIN, handle(async (req) => {
  const to = U.isDate(req.query.to) ? req.query.to : today();
  const from = U.isDate(req.query.from) ? req.query.from : U.addDays(to, -365);
  if (from > to || Date.parse(to) - Date.parse(from) > 366 * 10 * 864e5) throw new AppError('Please choose a valid date range');
  const ctx = await I.load(req.user);
  return { from, to, ...I.analytics(ctx, { from, to, serviceName: clean(req.query.service, 120) }), serviceNames: [...new Set(ctx.services.map((s) => s.name))] };
}));
app.get('/api/reports/:type', A.need('admin', 'leader'), handle(async (req, res) => {
  const report = R.build(await I.load(req.user), req.params.type, req.query);
  if (req.query.format === 'xlsx') return R.toExcel(report, res);
  if (req.query.format === 'pdf') return R.toPdf(report, res);
  return { success: true, ...report };
}));

// Monthly consistency report (report.html). Each service held in the month counts once.
const CONSISTENT_THRESHOLD = 0.75;
app.get('/reports/monthly', A.need('admin', 'leader'), handle(async (req) => {
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '') ? req.query.month : today().slice(0, 7);
  const ctx = await I.load(req.user);
  const now = today();
  const services = ctx.services.filter((s) => s.service_date.startsWith(month) && s.status !== 'cancelled' && ctx.held.has(s.id) && s.expected !== 'none');
  const people = [];
  ctx.people.filter((p) => p.status !== 'archived').forEach((p) => {
    const mine = (ctx.byPerson.get(p.id) || []).filter((a) => a.date.startsWith(month));
    const attended = new Set(mine.map((a) => a.service_id));
    const joined = [p.first_visit_date, p.membership_date, String(p.created_at || '').slice(0, 10)].filter(Boolean).sort()[0] || '';
    const eligible = services.filter((s) => s.service_date >= joined && (s.service_date < now || attended.has(s.id)) && I.expectedOf(p, s));
    if (!mine.length && (p.type !== 'member' || p.status !== 'active' || !eligible.length)) return;
    const came = eligible.filter((s) => attended.has(s.id)).length;
    const rate = eligible.length ? came / eligible.length : attended.size ? 1 : 0;
    const status = !mine.length ? 'none' : eligible.length && came === eligible.length ? 'every' : rate >= CONSISTENT_THRESHOLD ? 'consistent' : 'occasional';
    people.push({ name: p.name, phone: p.phone, type: p.type, leader: p.leader, attended: came, expected: eligible.length, extra: attended.size - came, rate, status, dates: [...new Set(mine.map((a) => a.date))].sort() });
  });
  people.sort((a, b) => b.attended - a.attended || a.name.localeCompare(b.name));
  return { success: true, month, serviceCount: services.length, serviceDates: [...new Set(services.map((s) => s.service_date))], threshold: CONSISTENT_THRESHOLD, people };
}));

// ---------------- Birthdays and anniversaries ----------------
const birthdayPeople = (day, month) => q("SELECT * FROM members WHERE birthday_day = ? AND birthday_month = ? AND status = 'active' ORDER BY name", [day, month]);
const todayParts = () => { const [, m, d] = today().split('-').map(Number); return [d, m]; };
const dateLabel = () => new Date(today() + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
app.get('/birthdays/today', ANY, handle(async (req) => {
  const people = await birthdayPeople(...todayParts());
  return people.filter((p) => req.user.role !== 'leader' || p.leader_id === req.user.leader_id).map((p) => ({ id: p.id, name: p.name }));
}));
app.get('/api/upcoming', A.need('admin', 'leader'), handle(async (req) => {
  const ctx = await I.load(req.user);
  const now = today();
  const days = Math.min(90, int(req.query.days) || 30);
  const next = (month, day) => {
    const year = Number(now.slice(0, 4));
    for (const y of [year, year + 1]) {
      const d = new Date(Date.UTC(y, month - 1, day)).toISOString().slice(0, 10); // 29 Feb rolls to 1 Mar
      if (d >= now) return d;
    }
    return null;
  };
  const birthdays = [], anniversaries = [];
  ctx.people.filter((p) => p.status === 'active').forEach((p) => {
    if (p.birthday_day && p.birthday_month) {
      const d = next(p.birthday_month, p.birthday_day);
      if (d && d <= U.addDays(now, days)) birthdays.push({ id: p.id, name: p.name, phone: p.phone, date: d });
    }
    if (p.type === 'member' && p.membership_date) {
      const d = next(Number(p.membership_date.slice(5, 7)), Number(p.membership_date.slice(8)));
      const years = d ? Number(d.slice(0, 4)) - Number(p.membership_date.slice(0, 4)) : 0;
      if (years > 0 && d <= U.addDays(now, days)) anniversaries.push({ id: p.id, name: p.name, date: d, years });
    }
  });
  const byDate = (a, b) => a.date.localeCompare(b.date);
  return { birthdays: birthdays.sort(byDate), anniversaries: anniversaries.sort(byDate) };
}));
// External daily scheduler hook (e.g. cron-job.org), protected by a secret.
app.get('/birthdays/send-today', handle(async (req) => {
  if (!process.env.BIRTHDAY_CRON_SECRET || req.query.token !== process.env.BIRTHDAY_CRON_SECRET) throw new AppError('Unauthorized', 401);
  return { success: true, ...(await sendBirthdayEmailIfAny(await birthdayPeople(...todayParts()), dateLabel())) };
}));

app.use((req, res) => res.status(404).json({ success: false, message: 'Not found' }));
app.use((err, req, res, next) => {
  if (err instanceof AppError) return res.status(err.status).json({ success: false, message: err.message, ...err.extra });
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(400).json({ success: false, message: 'Invalid request' });
  console.error(req.method, req.path, err);
  if (res.headersSent) return res.end();
  res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
});

function scheduleBirthdayEmail() {
  const m = String(process.env.BIRTHDAY_EMAIL_TIME || '06:00').trim().match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  let hh = m ? Number(m[1]) : 6;
  let mm = m ? Number(m[2]) : 0;
  if (m?.[3]?.toLowerCase() === 'pm' && hh < 12) hh += 12;
  if (m?.[3]?.toLowerCase() === 'am' && hh === 12) hh = 0;
  if (hh > 23 || mm > 59) { hh = 6; mm = 0; }
  cron.schedule(`${mm} ${hh} * * *`, async () => {
    try { console.log('Birthday email check:', await sendBirthdayEmailIfAny(await birthdayPeople(...todayParts()), dateLabel())); }
    catch (e) { console.error('Birthday email check failed:', e.message); }
  }, { timezone: process.env.BIRTHDAY_TZ || 'Africa/Accra' });
}

async function start() {
  if (!(await isMigrated())) {
    // An empty database is safe to set up automatically. One with data must be backed up and upgraded on purpose.
    const [r] = await q("SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('members','attendance')");
    if (r.c && process.env.AUTO_MIGRATE !== 'true') throw new Error('The database has not been upgraded yet. Run "npm run migrate" once (it makes a backup first). See README.md.');
    console.log('Setting up the database:', await migrate());
  }
  if (!(await q('SELECT COUNT(*) AS c FROM users'))[0].c) {
    const username = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
    if (username && process.env.ADMIN_PASSWORD) {
      await q("INSERT INTO users (username, name, password_hash, role) VALUES (?, 'Administrator', ?, 'admin')", [username, await A.hashPassword(process.env.ADMIN_PASSWORD)]);
      console.log(`First administrator account "${username}" created.`);
    } else console.warn('No accounts yet. Set ADMIN_USERNAME and ADMIN_PASSWORD, then restart.');
  }
  const port = process.env.PORT || 3000;
  app.listen(port, () => { console.log('Church attendance server running on port ' + port); scheduleBirthdayEmail(); });
}
start().catch((e) => { console.error(e.message); process.exit(1); });
