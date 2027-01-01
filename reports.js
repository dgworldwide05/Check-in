// One report builder feeds the screen, Excel and PDF, so all three always agree.
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const path = require('path');
const U = require('./util');
const I = require('./insights');

const TYPES = {
  daily: 'Daily attendance', weekly: 'Weekly attendance', monthly: 'Monthly attendance', annual: 'Annual attendance',
  member: 'Member attendance history', visitors: 'Visitor attendance', conversions: 'Visitor conversion',
  departments: 'Department attendance', leaders: 'Leader attendance', absentees: 'Absentee follow-up', growth: 'Membership growth'
};
const STATUS = { pending: 'Pending', contacted: 'Contacted', in_progress: 'Follow-up in progress', resolved: 'Resolved' };
const FLAG = { missed2: 'Missed 2+ in a row', missed4: 'Missed 4+ in a row', declining: 'Declining' };
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const time = (ts) => String(ts || '').slice(11, 16);

function range(type, f) {
  const base = U.isDate(f.from) ? f.from : U.today();
  if (type === 'daily') return [base, base];
  if (type === 'weekly') { const s = U.addDays(base, -U.weekday(base)); return [s, U.addDays(s, 6)]; }
  if (type === 'monthly') { const s = base.slice(0, 7) + '-01'; return [s, U.addDays(U.addDays(s, 32).slice(0, 7) + '-01', -1)]; }
  if (type === 'annual') return [base.slice(0, 4) + '-01-01', base.slice(0, 4) + '-12-31'];
  return [U.isDate(f.from) ? f.from : '2000-01-01', U.isDate(f.to) ? f.to : U.today()];
}

function build(ctx, type, f) {
  if (!TYPES[type]) throw new U.AppError('Unknown report');
  const [from, to] = range(type, f);
  const leaderId = U.int(f.leaderId);
  const dept = U.clean(f.department, 80);
  const serviceName = U.clean(f.service, 120);
  const personOk = (p) => (!leaderId || p?.leader_id === leaderId) && (!dept || U.deptList(p?.department).includes(dept));
  const rows = ctx.attendance.filter((a) => a.date >= from && a.date <= to &&
    (!serviceName || ctx.svc.get(a.service_id).name === serviceName) && ((!leaderId && !dept) || personOk(ctx.personById.get(a.person_id))));
  const people = ctx.people.filter(personOk);
  const views = () => people.map((p) => I.view(ctx, p));
  const out = (columns, data) => ({ type, title: TYPES[type], from, to, columns, rows: data });
  const detail = (list) => out(['Date', 'Service', 'Name', 'ID', 'Phone', 'Type', 'Leader', 'Department', 'Time (GMT)'], list.map((a) => {
    const p = ctx.personById.get(a.person_id);
    return [a.date, ctx.svc.get(a.service_id).name, a.name, (p && (a.type === 'visitor' ? p.visitor_id : p.member_id)) || '', a.phone || '', cap(a.type), p?.leader || '', a.department || '', time(a.created_at)];
  }));

  if (type === 'daily') return detail(rows);
  if (type === 'weekly' || type === 'monthly' || type === 'annual') {
    const g = new Map();
    rows.forEach((a) => {
      const s = ctx.svc.get(a.service_id);
      if (!g.has(s.id)) g.set(s.id, [s.service_date, s.name, 0, 0, 0]);
      const r = g.get(s.id); r[a.type === 'visitor' ? 3 : 2]++; r[4]++;
    });
    return out(['Date', 'Service', 'Members', 'Visitors', 'Total'], [...g.values()].sort((a, b) => a[0].localeCompare(b[0])));
  }
  if (type === 'member') {
    const id = U.int(f.personId);
    if (!id) throw new U.AppError('Choose a person for this report');
    if (!ctx.personById.has(id)) throw new U.AppError('You do not have access to that person', 403);
    const r = detail(rows.filter((a) => a.person_id === id));
    r.title += ' - ' + ctx.personById.get(id).name;
    return r;
  }
  if (type === 'visitors') return detail(rows.filter((a) => a.type === 'visitor'));
  if (type === 'conversions') {
    return out(['Name', 'Member ID', 'Visitor ID', 'First visit', 'Converted on', 'How', 'Leader', 'Services attended'],
      views().filter((p) => p.conversionSource && String(p.convertedAt).slice(0, 10) >= from && String(p.convertedAt).slice(0, 10) <= to)
        .map((p) => [p.name, p.memberId, p.visitorId || '', p.firstVisit || '', String(p.convertedAt).slice(0, 10), cap(p.conversionSource), p.leader || '', p.total]));
  }
  if (type === 'departments' || type === 'leaders') {
    const g = new Map();
    const keys = (p) => (type === 'leaders' ? [p?.leader || 'No leader'] : U.deptList(p?.department).length ? U.deptList(p.department) : ['No department']);
    const get = (k) => { if (!g.has(k)) g.set(k, { people: 0, came: new Set(), total: 0 }); return g.get(k); };
    people.filter((p) => p.type === 'member' && p.status === 'active').forEach((p) => keys(p).forEach((k) => get(k).people++));
    rows.filter((a) => a.type === 'member').forEach((a) => keys(ctx.personById.get(a.person_id)).forEach((k) => { const r = get(k); r.total++; if (a.person_id) r.came.add(a.person_id); }));
    return out([type === 'leaders' ? 'Leader' : 'Department', 'Active members', 'Members who came', 'Total attendances', 'Came (%)'],
      [...g.entries()].map(([k, v]) => [k, v.people, v.came.size, v.total, v.people ? Math.min(100, Math.round((v.came.size / v.people) * 100)) : 0]).sort((a, b) => b[3] - a[3]));
  }
  if (type === 'absentees') {
    return out(['Name', 'Member ID', 'Phone', 'Leader', 'Reason', 'Missed in a row', 'Last attended', 'Attendance (%)', 'Follow-up status'],
      views().filter((p) => p.flag).sort((a, b) => b.missedStreak - a.missedStreak)
        .map((p) => [p.name, p.memberId, p.phone || '', p.leader || '', FLAG[p.flag], p.missedStreak, p.lastAttendance || 'Never', p.percentage ?? '', STATUS[p.followStatus]]));
  }
  // growth
  const a = I.analytics(ctx, { from: from === '2000-01-01' ? (ctx.people.map((p) => p.membership_date || p.first_visit_date).filter(Boolean).sort()[0] || U.today()) : from, to });
  return out(['Month', 'New visitors', 'Converted to members', 'Total members at month end'], a.growth.map((g) => [g.label, g.newVisitors, g.converted, g.members]));
}

// Text that starts with = + - @ could run as a formula in a spreadsheet, so it is quoted.
const safeCell = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) && !/^\+233\d{9}$/.test(v) ? "'" + v : v);

async function toExcel(r, res) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Report');
  ws.addRow(['Dwellers Gold Worldwide']).font = { bold: true, size: 14 };
  ws.addRow([`${r.title} (${r.from} to ${r.to})`]);
  ws.addRow([]);
  const head = ws.addRow(r.columns);
  head.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF111111' } }; });
  r.rows.forEach((row) => ws.addRow(row.map(safeCell)));
  ws.columns.forEach((col, i) => { col.width = Math.min(40, Math.max(12, ...[r.columns[i], ...r.rows.map((x) => x[i])].map((v) => String(v ?? '').length + 2))); });
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${r.type}_${r.from}_${r.to}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

function toPdf(r, res) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${r.type}_${r.from}_${r.to}.pdf"`);
  doc.pipe(res);
  try { doc.image(path.join(__dirname, '..', 'public', 'logo.png'), 36, 28, { height: 40 }); } catch (e) { /* logo is optional */ }
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#111').text(r.title, 36, 78);
  doc.font('Helvetica').fontSize(9).fillColor('#666').text(`${r.from} to ${r.to}  |  ${r.rows.length} rows`);
  const width = doc.page.width - 72;
  const weights = r.columns.map((c, i) => Math.min(28, Math.max(7, c.length, ...r.rows.slice(0, 200).map((x) => String(x[i] ?? '').length))));
  const sum = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map((w) => (w / sum) * width);
  let y = doc.y + 10;
  const line = (cells, bold) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor('#222');
    const h = Math.max(...cells.map((c, i) => doc.heightOfString(String(c ?? ''), { width: widths[i] - 6 }))) + 6;
    if (y + h > doc.page.height - 50) { doc.addPage(); y = 36; if (!bold) line(r.columns, true); doc.font('Helvetica').fontSize(8).fillColor('#222'); }
    let x = 36;
    cells.forEach((c, i) => { doc.text(String(c ?? ''), x + 3, y + 3, { width: widths[i] - 6 }); x += widths[i]; });
    y += h;
    doc.moveTo(36, y).lineTo(36 + width, y).strokeColor('#ddd').stroke();
  };
  line(r.columns, true);
  r.rows.forEach((row) => line(row, false));
  if (!r.rows.length) doc.fontSize(9).fillColor('#999').text('No records for these filters.', 36, y + 10);
  doc.end();
}

module.exports = { TYPES, build, toExcel, toPdf };
