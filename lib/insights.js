// Every number on the dashboard, analytics, follow-up and reports is computed here from database rows.
const { q } = require('../db');
const U = require('./util');
const { PERSON_SQL, CONVERT_AFTER } = require('./people');

// A leader only ever receives rows belonging to the people assigned to them.
async function load(user) {
  const leaderOnly = user.role === 'leader';
  const scope = leaderOnly ? ' WHERE m.leader_id = ?' : '';
  const params = leaderOnly ? [user.leader_id || -1] : [];
  const people = await q(PERSON_SQL + scope + ' ORDER BY m.name', params);
  const services = await q('SELECT * FROM services ORDER BY service_date, start_time, id');
  const rows = await q(`SELECT a.id, a.person_id, a.service_id, a.name, a.phone, a.type, a.department, a.location, a.date, a.created_at, a.method
    FROM attendance a ${leaderOnly ? 'JOIN members m ON m.id = a.person_id AND m.leader_id = ?' : ''} WHERE a.voided_at IS NULL ORDER BY a.date, a.id`, params);
  // A service counts as "held" when it is not cancelled and at least one person was checked in.
  const held = new Set((await q('SELECT DISTINCT service_id AS id FROM attendance WHERE voided_at IS NULL AND service_id IS NOT NULL')).map((r) => r.id));
  const followups = await q(`SELECT f.* FROM followups f ${leaderOnly ? 'JOIN members m ON m.id = f.person_id AND m.leader_id = ?' : ''} ORDER BY f.id`, params);

  const svc = new Map(services.map((s) => [s.id, s]));
  const personById = new Map(people.map((p) => [p.id, p]));
  const attendance = rows.filter((a) => svc.has(a.service_id) && svc.get(a.service_id).status !== 'cancelled');
  const byPerson = new Map();
  attendance.forEach((a) => {
    if (!a.person_id) return;
    if (!byPerson.has(a.person_id)) byPerson.set(a.person_id, []);
    byPerson.get(a.person_id).push(a);
  });
  return { user, people, personById, services, svc, attendance, byPerson, held, followups };
}

function expectedOf(person, service) {
  if (service.expected === 'all') return true;
  if (service.expected === 'departments') {
    const want = U.deptList(service.departments);
    return U.deptList(person.department).some((d) => want.includes(d));
  }
  return false;
}

function stats(ctx, p) {
  const mine = ctx.byPerson.get(p.id) || [];
  const attended = new Set(mine.map((a) => a.service_id));
  const joined = [p.first_visit_date, p.membership_date, String(p.created_at || '').slice(0, 10)].filter(Boolean).sort()[0] || '0000';
  const now = U.today();
  // Services this person was expected at: held, past (or already attended), and on/after they joined.
  const eligible = ctx.services.filter((s) => s.status !== 'cancelled' && ctx.held.has(s.id) && s.service_date >= joined &&
    (s.service_date < now || attended.has(s.id)) && expectedOf(p, s));
  const came = eligible.filter((s) => attended.has(s.id)).length;
  let missedStreak = 0;
  for (let i = eligible.length - 1; i >= 0 && !attended.has(eligible[i].id); i--) missedStreak++;
  const recent = eligible.slice(-4);
  const before = eligible.slice(-8, -4);
  const hits = (list) => list.filter((s) => attended.has(s.id)).length;
  const declining = recent.length === 4 && before.length === 4 && hits(before) - hits(recent) >= 2;
  const followable = p.type === 'member' && p.status === 'active';
  const flag = !followable ? null : missedStreak >= 4 ? 'missed4' : missedStreak >= 2 ? 'missed2' : declining ? 'declining' : null;

  const history = ctx.followups.filter((f) => f.person_id === p.id);
  const last = history[history.length - 1];
  let followStatus = last?.status || 'pending';
  // A "resolved" follow-up from before the current run of absences does not close the new one.
  if (flag && last?.status === 'resolved' && missedStreak >= 2 && String(last.created_at).slice(0, 10) < eligible[eligible.length - missedStreak].service_date) followStatus = 'pending';

  return {
    total: attended.size,
    lastAttendance: mine.length ? mine.map((a) => a.date).sort().pop() : null,
    eligible: eligible.length, attendedEligible: came,
    percentage: eligible.length ? Math.round((came / eligible.length) * 100) : null,
    missedStreak, declining, flag, followStatus
  };
}

const age = (p) => (p.birth_year ? Number(U.today().slice(0, 4)) - p.birth_year : null);
const isWorker = (p) => U.deptList(p.department).length > 0;

function view(ctx, p) {
  return {
    id: p.id, name: p.name, phone: p.phone, type: p.type, status: p.status, memberId: p.member_id, visitorId: p.visitor_id,
    department: p.department, leaderId: p.leader_id, leader: p.leader, familyId: p.family_id, family: p.family, gender: p.gender,
    birthYear: p.birth_year, age: age(p), birthdayDay: p.birthday_day, birthdayMonth: p.birthday_month, location: p.location,
    firstVisit: p.first_visit_date, membershipDate: p.membership_date, convertedAt: p.converted_at, conversionSource: p.conversion_source,
    registeredAt: p.created_at, ...stats(ctx, p)
  };
}

// Reads only the chosen day, so the dashboard's auto-refresh stays cheap as history grows.
async function daySummary(user, date, serviceId) {
  const params = [date];
  let where = "a.date = ? AND a.voided_at IS NULL AND s.status <> 'cancelled'";
  if (serviceId) { where += ' AND a.service_id = ?'; params.push(serviceId); }
  if (user.role === 'leader') { where += ' AND m.leader_id = ?'; params.push(user.leader_id || -1); }
  const rows = await q(`SELECT a.type, a.department, m.gender, m.birth_year,
      EXISTS (SELECT 1 FROM attendance b JOIN services t ON t.id = b.service_id WHERE b.person_id = a.person_id AND b.voided_at IS NULL
        AND t.status <> 'cancelled' AND (b.date < a.date OR (b.date = a.date AND b.id < a.id))) AS came_before
    FROM attendance a JOIN services s ON s.id = a.service_id LEFT JOIN members m ON m.id = a.person_id WHERE ${where}`, params);
  const s = { total: rows.length, members: 0, visitors: 0, firstTime: 0, returning: 0, workers: 0, nonWorkers: 0, men: 0, women: 0, children: 0, youth: 0 };
  rows.forEach((a) => {
    if (a.type === 'visitor') { s.visitors++; if (a.came_before) s.returning++; else s.firstTime++; } else s.members++;
    if (U.deptList(a.department).length) s.workers++; else s.nonWorkers++;
    if (a.gender === 'Male') s.men++;
    if (a.gender === 'Female') s.women++;
    const y = age(a);
    if (y !== null && y < 13) s.children++;
    else if (y !== null && y <= 35) s.youth++;
  });
  return s;
}

function totals(ctx) {
  const views = ctx.people.map((p) => view(ctx, p));
  const live = views.filter((p) => p.status !== 'archived');
  const monthStart = U.today().slice(0, 8) + '01';
  return {
    members: live.filter((p) => p.type === 'member').length,
    activeVisitors: live.filter((p) => p.type === 'visitor' && p.status === 'active').length,
    newMembers: live.filter((p) => p.type === 'member' && p.membershipDate >= monthStart).length,
    converted: views.filter((p) => p.conversionSource).length,
    needFollowUp: views.filter((p) => p.flag && p.followStatus !== 'resolved').length
  };
}

function visitorSummary(ctx) {
  const visitors = ctx.people.filter((p) => p.type === 'visitor' && p.status !== 'archived').map((p) => view(ctx, p));
  return {
    total: visitors.length,
    firstTime: visitors.filter((v) => v.total === 1).length,
    returning: visitors.filter((v) => v.total > 1).length,
    oneToThree: visitors.filter((v) => v.total >= 1 && v.total < CONVERT_AFTER).length,
    qualified: ctx.people.filter((p) => p.conversion_source === 'automatic').length,
    converted: ctx.people.filter((p) => p.conversion_source).length
  };
}

function analytics(ctx, { from, to, serviceName }) {
  const rows = ctx.attendance.filter((a) => a.date >= from && a.date <= to && (!serviceName || ctx.svc.get(a.service_id).name === serviceName));
  const group = (keyFn) => {
    const m = new Map();
    rows.forEach((a) => {
      for (const k of [].concat(keyFn(a))) {
        if (!m.has(k)) m.set(k, { label: k, members: 0, visitors: 0, total: 0 });
        const g = m.get(k);
        g.total++; if (a.type === 'visitor') g.visitors++; else g.members++;
      }
    });
    return [...m.values()];
  };
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  const byTotal = (a, b) => b.total - a.total;
  const weekStart = (d) => U.addDays(d, -U.weekday(d));

  const months = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = U.addDays(m + '-28', 7).slice(0, 7)) months.push(m);
  const growth = months.map((m) => {
    const end = m + '-31';
    return {
      label: m,
      newVisitors: ctx.people.filter((p) => (p.type === 'visitor' || p.conversion_source) && String(p.first_visit_date || '').startsWith(m)).length,
      members: ctx.people.filter((p) => p.type === 'member' && p.membership_date && p.membership_date <= end).length,
      converted: ctx.people.filter((p) => String(p.converted_at || '').startsWith(m)).length
    };
  });

  const everVisitor = ctx.people.filter((p) => p.type === 'visitor' || p.conversion_source);
  const converted = everVisitor.filter((p) => p.conversion_source).length;

  const perService = new Map();
  rows.forEach((a) => {
    const s = ctx.svc.get(a.service_id);
    if (!perService.has(s.name)) perService.set(s.name, { label: s.name, total: 0, ids: new Set() });
    const g = perService.get(s.name); g.total++; g.ids.add(s.id);
  });

  return {
    total: rows.length,
    weekly: group((a) => weekStart(a.date)).sort(byLabel),
    monthly: group((a) => a.date.slice(0, 7)).sort(byLabel),
    yearly: group((a) => a.date.slice(0, 4)).sort(byLabel),
    departments: group((a) => { const d = U.deptList(a.department); return d.length ? d : 'No department'; }).sort(byTotal),
    leaders: group((a) => ctx.personById.get(a.person_id)?.leader || 'No leader').sort(byTotal),
    services: [...perService.values()].map((g) => ({ label: g.label, total: g.total, sessions: g.ids.size, average: Math.round((g.total / g.ids.size) * 10) / 10 })).sort(byTotal),
    growth,
    conversion: { visitorsEver: everVisitor.length, converted, rate: everVisitor.length ? Math.round((converted / everVisitor.length) * 100) : 0 }
  };
}

module.exports = { load, stats, view, expectedOf, daySummary, totals, visitorSummary, analytics, isWorker, age };
