// End-to-end tests against a REAL MySQL/MariaDB server. It creates and drops its own database.
//   DB_HOST=127.0.0.1 DB_USER=... DB_PASSWORD=... npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const mysql = require('mysql2/promise');

const DB = 'dgw_test_' + process.pid;
const PORT = 3900 + (process.pid % 90);
const BASE = 'http://localhost:' + PORT;
const cfg = { host: process.env.DB_HOST || '127.0.0.1', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', port: Number(process.env.DB_PORT) || 3306 };
let server, sql;

function client() {
  let cookie = '';
  const call = async (url, body, method) => {
    const res = await fetch(BASE + url, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') && !res.headers.get('content-disposition') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, type };
  };
  return call;
}
const admin = client(), leader = client(), officer = client(), anon = client();
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.data)); return r.data; };
let L1, L2;

async function service(name, offset, expected = 'all') {
  ok(await admin('/api/services', { name, date: day(offset), expected }));
  const list = ok(await admin('/api/services?date=' + day(offset)));
  return Math.max(...list.filter((s) => s.name === name).map((s) => s.id));
}
async function addPerson(name, phone, type = 'visitor', extra = {}) {
  return ok(await admin('/api/people', { name, phone, type, ...extra })).person.id;
}
const checkin = async (personId, serviceId) => ok(await admin('/api/checkin', { personId, serviceId }));
const profile = async (id) => ok(await admin('/api/people/' + id));

test.before(async () => {
  sql = await mysql.createConnection(cfg);
  await sql.query(`CREATE DATABASE ${DB}`);
  server = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DB_HOST: cfg.host, DB_USER: cfg.user, DB_PASSWORD: cfg.password, DB_NAME: DB, DB_SSL: 'false', PORT, ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin-pass-123' }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/login.html'); break; } catch (e) { await new Promise((r) => setTimeout(r, 200)); } }
  ok(await admin('/api/login', { username: 'admin', password: 'admin-pass-123' }));
  [L1, L2] = ok(await admin('/leaders')).map((l) => l.id);
});
test.after(async () => { server.kill(); await sql.query(`DROP DATABASE ${DB}`); await sql.end(); });

let s1, s2, s3, s4, s5, visitor;

test('1-2 register a visitor and record first attendance', async () => {
  [s1, s2, s3, s4, s5] = [await service('Sunday Feast Service', -14), await service('Prayer Meeting', -12, 'none'), await service('Thursday In His Presence Service', -10), await service('Conference', -7, 'none'), await service('Special Program', -7, 'none')];
  visitor = await addPerson('Ama Serwaa', '0241112223', 'visitor', { location: 'Tafo', leaderId: L1 });
  const r = await checkin(visitor, s1);
  assert.strictEqual(r.count, 1);
  assert.strictEqual(r.person.type, 'visitor');
  assert.match(r.person.code, /^DGW-V-\d{5}$/);
});

test('5 duplicate scans and manual duplicates do not count, even when simultaneous', async () => {
  const { code } = await profile(visitor);
  const results = await Promise.all(Array.from({ length: 6 }, () => admin('/api/checkin/scan', { code: 'DGW:' + code, serviceId: s1 })));
  results.forEach((r) => assert.strictEqual(ok(r).already, true));
  assert.strictEqual((await checkin(visitor, s1)).count, 1);
  const [rows] = await sql.query(`SELECT COUNT(*) c FROM ${DB}.attendance WHERE person_id = ?`, [visitor]);
  assert.strictEqual(rows[0].c, 1);
});

test('7 cancelled events do not count', async () => {
  assert.strictEqual((await checkin(visitor, s2)).count, 2);
  ok(await admin('/api/services/' + s2, { status: 'cancelled' }, 'PUT'));
  assert.strictEqual((await profile(visitor)).person.total, 1);
  assert.strictEqual((await admin('/api/checkin', { personId: visitor, serviceId: s2 })).status, 400);
});

test('3-4-6 four different services (two on one day) convert automatically', async () => {
  assert.strictEqual((await checkin(visitor, s3)).converted, false);
  const third = await checkin(visitor, s4);
  assert.deepStrictEqual([third.count, third.converted, third.person.type], [3, false, 'visitor']);
  const fourth = await checkin(visitor, s5); // same date as s4
  assert.deepStrictEqual([fourth.count, fourth.converted, fourth.person.type], [4, true, 'member']);
  assert.match(fourth.person.memberId, /^DGW-M-\d{5}$/);
});

test('8 history is preserved and the person leaves the visitor list', async () => {
  const p = await profile(visitor);
  assert.strictEqual(p.person.conversionSource, 'automatic');
  assert.ok(p.person.convertedAt && p.person.visitorId && p.person.memberId);
  assert.strictEqual(p.person.leaderId, L1);
  assert.strictEqual(p.history.filter((h) => h.type === 'visitor').length, 5); // includes the cancelled one
  const v = ok(await admin('/api/visitors'));
  assert.ok(!v.visitors.some((x) => x.id === visitor));
  assert.ok(v.converted.some((x) => x.id === visitor));
  assert.strictEqual(v.summary.qualified, 1);
  const again = await checkin(visitor, await service('Later Service', -1));
  assert.deepStrictEqual([again.converted, again.person.type], [false, 'member']);
});

test('restoring a cancelled service can complete the count', async () => {
  const id = await addPerson('Yaw Boat', '0242223334');
  for (const s of [s1, s3, s4]) await checkin(id, s);
  const x = await service('Extra Night', -3);
  await checkin(await addPerson('Other One', '0242223335'), x);
  ok(await admin('/api/services/' + s5, { status: 'cancelled' }, 'PUT'));
  await sql.query(`INSERT INTO ${DB}.attendance (name, type, person_id, service_id, date) VALUES ('Yaw Boat','visitor',?,?,?)`, [id, s5, day(-7)]);
  assert.strictEqual((await profile(id)).person.type, 'visitor');
  ok(await admin('/api/services/' + s5, { status: 'scheduled' }, 'PUT'));
  assert.strictEqual((await profile(id)).person.type, 'member');
});

test('9-10 manual conversion with one attendance, member ID, no duplicates', async () => {
  const id = await addPerson('Kojo Antwi', '0243334445');
  await checkin(id, s1);
  const r = ok(await admin(`/api/people/${id}/convert`, { leaderId: L2, departments: ['Ushers'] }));
  assert.strictEqual(r.memberId, 'DGW-M-' + String(id).padStart(5, '0'));
  const p = await profile(id);
  assert.deepStrictEqual([p.person.type, p.person.conversionSource, p.person.department, p.person.total], ['member', 'manual', 'Ushers', 1]);
  assert.ok(p.audit.some((a) => a.action === 'visitor.converted.manual' && a.username === 'admin'));
  assert.strictEqual((await admin(`/api/people/${id}/convert`, {})).status, 400);
  // same phone and name again is the same person; a different name is a conflict a human must resolve
  assert.strictEqual(ok(await admin('/api/people', { name: 'kojo  antwi', phone: '+233243334445' })).person.id, id);
  const conflict = await admin('/api/people', { name: 'Akua Antwi', phone: '0243334445' });
  assert.deepStrictEqual([conflict.status, conflict.data.conflict], [409, true]);
  assert.notStrictEqual(ok(await admin('/api/people', { name: 'Akua Antwi', phone: '0243334445', forceNew: true })).person.id, id);
});

test('two quick registrations of the same new person create one record', async () => {
  const body = { name: 'Twin Tap', phone: '0244445556' };
  const [a, b] = await Promise.all([admin('/api/people', body), admin('/api/people', body)]);
  assert.strictEqual(ok(a).person.id, ok(b).person.id);
});

test('11 leader assignment and change', async () => {
  const id = await addPerson('Efua Dan', '0245556667', 'member', { leaderId: L1 });
  assert.strictEqual(ok(await admin(`/members/${id}/leader`, { leaderId: L2 }, 'PUT')).success, true);
  assert.strictEqual((await profile(id)).person.leaderId, L2);
  assert.strictEqual((await checkin(id, s1)).person.leader, ok(await admin('/leaders'))[1].name);
});

test('12 leaders see only their own people, enforced by the server', async () => {
  ok(await admin('/api/users', { username: 'lead1', password: 'leader-pass-1', name: 'Leader One', role: 'leader', leaderId: L1 }));
  ok(await leader('/api/login', { username: 'lead1', password: 'leader-pass-1' }));
  const mine = ok(await leader('/members'));
  assert.ok(mine.length > 0 && mine.every((p) => p.leaderId === L1));
  const [[other]] = await sql.query(`SELECT id FROM ${DB}.members WHERE leader_id = ? LIMIT 1`, [L2]);
  for (const [url, body, method] of [['/api/people/' + other.id], ['/api/people/999999'], [`/api/people/${other.id}/followups`, { kind: 'call', status: 'contacted' }], [`/api/reports/member?personId=${other.id}`]]) {
    assert.strictEqual((await leader(url, body, method)).status, 403, url);
  }
  for (const [url, body, method] of [['/api/users'], ['/api/backup'], ['/api/analytics'], ['/api/audit'], ['/api/lookup?q=ko'], ['/api/checkin', { personId: visitor, serviceId: s1 }],
    ['/api/services', { name: 'x', date: day(0) }], [`/api/people/${visitor}`, { name: 'Hack' }, 'PUT'], [`/members/${visitor}`, {}, 'DELETE'], ['/api/attendance/1/void', { reason: 'no no' }]]) {
    assert.strictEqual((await leader(url, body, method)).status, 403, url);
  }
  const report = ok(await leader('/api/reports/daily?from=' + day(-14) + '&leaderId=' + L2));
  assert.strictEqual(report.rows.length, 0);
  const myRows = ok(await leader('/attendance?date=' + day(-14)));
  assert.ok(myRows.every((r) => mine.some((p) => p.id === r.person_id)));
  ok(await leader(`/api/people/${visitor}/followups`, { kind: 'visit', status: 'resolved', notes: 'Visited at home' }));
});

test('13 administrator access, officer limits, signed-out visitors', async () => {
  for (const u of ['/api/users', '/api/audit', '/api/analytics', '/api/backup', '/members', '/api/visitors']) assert.strictEqual((await admin(u)).status, 200, u);
  for (const u of ['/members', '/attendance', '/api/lookup?q=ko', '/api/reports/daily', '/leaders', '/api/people/1', '/api/backup']) assert.strictEqual((await anon(u)).status, 401, u);
  ok(await admin('/api/users', { username: 'usher', password: 'usher-pass-1', name: 'Usher', role: 'officer' }));
  ok(await officer('/api/login', { username: 'usher', password: 'usher-pass-1' }));
  assert.strictEqual((await officer('/api/lookup?q=kojo')).status, 200);
  for (const u of ['/members', '/api/users', '/api/backup', '/api/reports/daily']) assert.strictEqual((await officer(u)).status, 403, u);
  const [[u]] = await sql.query(`SELECT password_hash FROM ${DB}.users WHERE username = 'usher'`);
  assert.ok(u.password_hash.startsWith('scrypt$') && !u.password_hash.includes('usher-pass'));
  assert.strictEqual((await anon('/api/login', { username: 'usher', password: 'wrong-password' })).status, 401);
  const cross = await fetch(BASE + '/api/logout', { method: 'POST', headers: { origin: 'https://evil.example' } });
  assert.strictEqual(cross.status, 403);
});

test('corrections are audited and can be undone', async () => {
  const id = await addPerson('Fix Me', '0246667778', 'member', { leaderId: L2 });
  await checkin(id, s1);
  const [a] = (await profile(id)).history;
  assert.strictEqual((await admin(`/api/attendance/${a.id}/void`, {})).status, 400);
  ok(await admin(`/api/attendance/${a.id}/void`, { reason: 'Wrong person' }));
  assert.strictEqual((await profile(id)).person.total, 0);
  assert.strictEqual((await checkin(id, s1)).count, 1);
  assert.ok(ok(await admin('/api/audit')).some((x) => x.action === 'attendance.removed'));
});

test('absence follows expected services only; follow-up status tracks', async () => {
  const id = await addPerson('Missing Mensah', '0247778889', 'member', { leaderId: L1 });
  await sql.query(`UPDATE ${DB}.members SET membership_date = ?, first_visit_date = ? WHERE id = ?`, [day(-30), day(-30), id]);
  let p = (await profile(id)).person;
  assert.ok(p.missedStreak >= 4 && p.flag === 'missed4', JSON.stringify(p));
  const before = p.eligible;
  const optional = await service('Optional Vigil', -2, 'none');
  const dept = await service('Ushers Meeting', -2, 'departments').catch(() => null);
  assert.strictEqual(dept, null, 'department service needs a department');
  await checkin(await addPerson('Someone', '0247778880'), optional);
  assert.strictEqual((await profile(id)).person.eligible, before);
  ok(await admin(`/api/people/${id}/followups`, { kind: 'call', status: 'in_progress', notes: 'Called' }));
  p = (await profile(id)).person;
  assert.strictEqual(p.followStatus, 'in_progress');
  assert.ok(ok(await admin('/api/followups')).absentees.some((x) => x.id === id));
});

test('archiving keeps history', async () => {
  ok(await admin('/members/' + visitor, {}, 'DELETE'));
  const p = await profile(visitor);
  assert.strictEqual(p.person.status, 'archived');
  assert.ok(p.history.length >= 5);
  ok(await admin('/api/people/' + visitor, { status: 'active' }, 'PUT'));
});

test('14 every report works on screen, Excel and PDF', async () => {
  const ExcelJS = require('exceljs');
  for (const t of ['daily', 'weekly', 'monthly', 'annual', 'member', 'visitors', 'conversions', 'departments', 'leaders', 'absentees', 'growth']) {
    const q = `/api/reports/${t}?from=${t === 'daily' ? day(-14) : day(-14)}&personId=${visitor}` + (t === 'conversions' || t === 'member' || t === 'visitors' || t === 'growth' || t === 'departments' || t === 'leaders' ? `&to=${day(0)}` : '');
    const json = ok(await admin(q));
    if (t === 'daily') assert.ok(json.rows.length >= 3);
    const x = await admin(q + '&format=xlsx');
    assert.strictEqual(x.status, 200, t);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.data);
    assert.strictEqual(wb.worksheets[0].rowCount, 4 + json.rows.length, t);
    const pdf = await admin(q + '&format=pdf');
    assert.strictEqual(pdf.data.subarray(0, 4).toString(), '%PDF', t);
  }
  const m = ok(await admin('/reports/monthly?month=' + day(-7).slice(0, 7)));
  assert.ok(m.serviceCount > 0 && m.people.every((p) => p.attended <= p.expected));
});

test('dashboard and analytics come from the database', async () => {
  const s = ok(await admin('/attendance/stats?date=' + day(-14)));
  const [[c]] = await sql.query(`SELECT COUNT(*) c FROM ${DB}.attendance WHERE date = ? AND voided_at IS NULL`, [day(-14)]);
  assert.strictEqual(s.total, c.c);
  assert.strictEqual(s.members + s.visitors, s.total);
  const a = ok(await admin('/api/analytics'));
  assert.strictEqual(a.weekly.reduce((n, w) => n + w.total, 0), a.total);
  assert.ok(a.conversion.converted >= 3);
});

test('public check-in: open service, shared phone, no private lookup', async () => {
  const info = ok(await anon('/public/info'));
  if (!info.services.length) {
    assert.strictEqual((await anon('/checkin/id', { phone: '0241112223' })).status, 400);
    await service('Today Service', 0);
  }
  const svc = ok(await anon('/public/info')).services[0].id;
  const pick = ok(await anon('/checkin/id', { phone: '0243334445' }));
  assert.strictEqual(pick.choosePerson.length, 2);
  assert.strictEqual(ok(await anon('/checkin/id', { phone: '0243334445', personId: pick.choosePerson[0].id, serviceId: svc })).success, true);
  const fresh = ok(await anon('/checkin', { name: "Nana O'Brien", phone: '0248889990', location: 'Asokwa', type: 'visitor', serviceId: svc }));
  assert.match(fresh.code, /^[a-f0-9]{24}$/);
  assert.strictEqual((await anon(`/qr/${fresh.code}.png`)).type, 'image/png');
  assert.strictEqual((await anon('/checkin', { name: 'Impostor', phone: '0248889990', location: 'x', serviceId: svc })).status, 409);
  assert.strictEqual((await anon('/member/0248889990')).status, 404);
  assert.strictEqual((await anon('/checkin', { name: '<img src=x>', phone: '0248880000', location: 'x', serviceId: svc })).status, 400);
});

test('dashboard counts first-time and returning visitors', async () => {
  const id = await addPerson('Count Check', '0247000001');
  const a = await service('Count A', -21), b = await service('Count B', -20);
  const before = ok(await admin('/attendance/stats?date=' + day(-20)));
  await checkin(id, a); await checkin(id, b);
  const first = ok(await admin(`/attendance/stats?date=${day(-21)}&serviceId=${a}`));
  const next = ok(await admin(`/attendance/stats?date=${day(-20)}&serviceId=${b}`));
  assert.deepStrictEqual([first.firstTime, first.returning, next.firstTime, next.returning], [1, 0, 0, 1]);
  assert.strictEqual(next.overall.activeVisitors, before.overall.activeVisitors);
});

test('scan shows full details, and self check-in shows the person their own count', async () => {
  const id = await addPerson('Card Person', '0247000002', 'member', { leaderId: L2 });
  await checkin(id, await service('Card A', -5));
  const { code } = await profile(id);
  const info = ok(await officer('/api/scan-info', { code: 'DGW:' + code }));
  assert.deepStrictEqual([info.card.name, info.card.count, !!info.card.leader, info.card.phone], ['Card Person', 1, true, '0247000002']);
  assert.strictEqual((await anon('/api/scan-info', { code })).status, 401);
  assert.strictEqual((await leader('/api/scan-info', { code })).status, 403);
  const [[{ c }]] = await sql.query(`SELECT COUNT(*) c FROM ${DB}.attendance WHERE person_id = ?`, [id]);
  assert.strictEqual(c, 1, 'viewing details must not check anyone in');
  await service('Card Today', 0);
  const svc = ok(await anon('/public/info')).services.find((s) => s.name === 'Card Today').id;
  const me = ok(await anon('/checkin/id', { phone: '0247000002', serviceId: svc }));
  assert.deepStrictEqual([me.count, me.type, !!me.leader, me.location, me.phone], [2, 'member', true, undefined, undefined]);
});

test('attendance officers only receive the three day totals', async () => {
  assert.deepStrictEqual(Object.keys(ok(await officer('/attendance/stats'))).filter((k) => k !== 'success').sort(), ['members', 'total', 'visitors']);
  assert.ok(ok(await admin('/attendance/stats')).overall);
});
