// Shared helpers. No passwords or PINs live here: the server checks every request.
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const STATUS_TEXT = { pending: 'Pending', contacted: 'Contacted', in_progress: 'In progress', resolved: 'Resolved' };
const FLAG_TEXT = { missed2: 'Missed 2+', missed4: 'Missed 4+', declining: 'Declining' };
const today = () => new Date().toISOString().slice(0, 10);
const niceDate = (d) => (d ? new Date(String(d).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');
const badge = (cls, text) => `<span class="badge ${esc(cls)}">${esc(text)}</span>`;
const birthday = (p) => (p.birthdayDay ? `${p.birthdayDay} ${MONTHS[p.birthdayMonth] || ''}` : '—');
let ME = null;

async function api(url, body, method) {
  const opts = body || method ? { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) } : {};
  let res;
  try { res = await fetch(url, opts); } catch (e) { toast('No connection. Please try again.', false); throw e; }
  const data = await res.json().catch(() => ({ success: false, message: 'Something went wrong' }));
  if (res.status === 401 && !url.startsWith('/api/login')) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('signed out'); }
  if (!res.ok) { const err = new Error(data.message); err.data = data; err.status = res.status; throw err; }
  return data;
}
function toast(text, ok = true) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'msg toast ' + (ok ? 'success' : 'error');
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), ok ? 4000 : 6000);
}
// Run a save action and show the server's answer
async function save(fn) {
  try { const r = await fn(); if (r?.message) toast(r.message); return r; }
  catch (e) { if (e.message !== 'signed out') toast(e.message, false); return null; }
}

// Everything that is not on the home screen. It is listed under "More".
const NAV = [
  ['attendance.html', 'Attendance list and church QR', ['admin', 'leader']],
  ['scan.html', 'Scan QR', ['admin']],
  ['visitors.html', 'Visitors', ['admin', 'leader']],
  ['followups.html', 'Follow-up and birthdays', ['admin', 'leader']],
  ['services.html', 'Services', ['admin']],
  ['report.html', 'Monthly report', ['admin', 'leader']],
  ['reports.html', 'Reports', ['leader']],
  ['analytics.html', 'Analytics', ['admin']],
  ['admin.html', 'Settings', ['admin']]
];
// The few buttons each role sees at the bottom of the screen
const TABS = {
  admin: [['home.html', 'Home', '🏠'], ['members.html', 'People', '👥'], ['reports.html', 'Reports', '📄'], ['more.html', 'More', '☰']],
  leader: [['home.html', 'Missing', '🔔'], ['home.html#people', 'My people', '👥'], ['more.html', 'More', '☰']],
  officer: [['home.html', 'Home', '🏠'], ['scan.html', 'Scan', '📷']]
};

// Draws the header and bottom buttons, and sends people who are not allowed elsewhere.
async function page(title, roles) {
  ME = (await api('/api/me')).user;
  if (!roles.includes(ME.role)) { location.href = '/home.html'; throw new Error('not allowed'); }
  const here = (location.pathname.split('/').pop() || 'home.html') + location.hash;
  const tabs = TABS[ME.role];
  const current = tabs.some((t) => t[0] === here) ? here : ME.role === 'officer' ? '' : 'more.html';
  $('header').innerHTML = `
    <div class="top">
      <div class="row" style="flex-wrap:nowrap"><img src="logo.png" style="height:44px" alt="Dwellers Gold Worldwide" />
        <div><p class="title">${esc(title)}</p><p class="sub" id="sub"></p></div></div>
      ${ME.role === 'officer' ? '<div class="row"><button class="btn tiny" onclick="changePassword()">Password</button><button class="btn tiny" onclick="signOut()">Sign out</button></div>' : ''}
    </div>`;
  document.querySelector('.tabbar')?.remove();
  const bar = document.createElement('nav');
  bar.className = 'tabbar';
  bar.innerHTML = tabs.map((t) => `<a class="${t[0] === current ? 'on' : ''}" href="${t[0]}"><span aria-hidden="true">${t[2]}</span>${t[1]}</a>`).join('');
  document.body.appendChild(bar);
  return ME;
}
async function signOut() { await api('/api/logout', {}); location.href = '/login.html'; }
function changePassword() {
  modal('Change password', `<label>Current password</label><input class="field" type="password" id="pw-old" autocomplete="current-password">
    <label>New password (8+ characters)</label><input class="field" type="password" id="pw-new" autocomplete="new-password">`,
    'Change password', () => api('/api/me/password', { current: $('pw-old').value, password: $('pw-new').value }));
}

// Pop-up form. onSave returns the server reply; the box closes on success.
function modal(title, html, button, onSave) {
  closeModal();
  const o = document.createElement('div');
  o.className = 'overlay'; o.id = 'modal';
  o.innerHTML = `<div class="card" role="dialog" aria-label="${esc(title)}"><div class="card-top"><h2>${esc(title)}</h2><button class="btn tiny" onclick="closeModal()">✕</button></div>
    ${html}${button ? `<button class="btn primary wide" id="modal-save" style="margin-top:14px">${esc(button)}</button>` : ''}<div class="msg" id="modal-msg"></div></div>`;
  document.body.appendChild(o);
  if (button) $('modal-save').onclick = async () => {
    const b = $('modal-save'); b.disabled = true;
    try { const r = await onSave(); if (r !== false) { closeModal(); if (r?.message) toast(r.message); } }
    catch (e) { const m = $('modal-msg'); if (m) { m.textContent = e.message; m.className = 'msg error'; } }
    finally { b.disabled = false; }
  };
}
function closeModal() { $('modal')?.remove(); }

const options = (list, selected, first) => (first === undefined ? '' : `<option value="">${esc(first)}</option>`) +
  list.map((x) => { const [v, t] = Array.isArray(x) ? x : [x, x]; return `<option value="${esc(v)}" ${String(v) === String(selected ?? '') ? 'selected' : ''}>${esc(t)}</option>`; }).join('');

function downloadCSV(name, rows) {
  const cell = (c) => { let v = String(c ?? ''); if (/^[=+\-@\t\r]/.test(v) && !/^\+233\d{9}$/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\n')], { type: 'text/csv' }));
  a.download = name; a.click();
}
function tableRows(id, rows, cols, empty) { $(id).innerHTML = rows.length ? rows.join('') : `<tr><td colspan="${cols}" class="empty">${esc(empty)}</td></tr>`; }

// ---- Person form (used for adding and editing) ----
let LEADERS = [], DEPTS = [];
async function loadLists() { [LEADERS, DEPTS] = await Promise.all([api('/leaders'), api('/api/departments')]); }
const leaderOptions = (sel, first = 'No leader yet') => options(LEADERS.map((l) => [l.id, l.name]), sel, first);
function deptChecks(selected) {
  const on = String(selected || '').split(',').map((s) => s.trim());
  return `<div class="checks" id="f-depts">${[...DEPTS, 'None'].map((d) => `<label><input type="checkbox" value="${esc(d)}" ${on.includes(d) ? 'checked' : ''} onchange="deptRule(this)"> ${esc(d)}</label>`).join('')}</div>`;
}
function deptRule(box) {
  const all = [...box.closest('.checks').querySelectorAll('input')];
  if (box.checked && box.value === 'None') all.forEach((b) => { if (b !== box) b.checked = false; });
  else if (box.checked) {
    all.find((b) => b.value === 'None').checked = false;
    if (all.filter((b) => b.checked).length > 3) { box.checked = false; toast('You can select up to 3 departments only', false); }
  }
}
function personForm(p = {}, { type } = {}) {
  const days = Array.from({ length: 31 }, (_, i) => i + 1);
  return `<label>Full name *</label><input class="field" id="f-name" value="${esc(p.name)}" placeholder="e.g. Kwame Asante">
    <label>Phone number</label><input class="field" type="tel" id="f-phone" maxlength="16" value="${esc(p.phone)}" placeholder="e.g. 0244123456">
    <label>Where do they stay?</label><input class="field" id="f-location" value="${esc(p.location)}" placeholder="e.g. Ahodwo, Kumasi">
    <label>Gender</label><select class="field" id="f-gender">${options(['Male', 'Female'], p.gender, 'Not recorded')}</select>
    <label>Birthday (optional)</label><div class="row" style="flex-wrap:nowrap">
      <select class="field" id="f-bday">${options(days, p.birthdayDay, 'Day')}</select>
      <select class="field" id="f-bmonth">${options(MONTHS.slice(1).map((m, i) => [i + 1, m]), p.birthdayMonth, 'Month')}</select>
      <input class="field" id="f-year" type="number" placeholder="Year born" value="${esc(p.birthYear)}"></div>
    ${type ? `<label>Member or visitor?</label><select class="field" id="f-type">${options([['visitor', 'Visitor'], ['member', 'Member']], type)}</select>` : ''}
    <label>Leader</label><select class="field" id="f-leader">${leaderOptions(p.leaderId)}</select>
    <label>Department (members, up to 3)</label>${deptChecks(p.department)}`;
}
function readPerson() {
  return {
    name: $('f-name').value, phone: $('f-phone').value, location: $('f-location').value, gender: $('f-gender').value,
    birthdayDay: $('f-bday').value, birthdayMonth: $('f-bmonth').value, birthYear: $('f-year').value,
    type: $('f-type')?.value, leaderId: $('f-leader').value,
    departments: [...document.querySelectorAll('#f-depts input:checked')].map((c) => c.value)
  };
}
// If the server suspects a duplicate, a person decides. Nothing is merged automatically.
async function registerWithCheck(url, body) {
  try { return await api(url, body); }
  catch (e) {
    if (!e.data?.conflict) throw e;
    const who = e.data.candidates.map((c) => `• ${c.name} (${c.type}${c.location ? ', ' + c.location : ''})`).join('\n');
    if (!confirm(`${e.message}\n\n${who}\n\nIf this is the SAME person, press Cancel and use search instead.\nPress OK only if this is a DIFFERENT person.`)) throw new Error('Not saved. Search for the existing person instead.');
    return api(url, { ...body, forceNew: true });
  }
}

// Name, ID, leader and department shown after a staff check-in
const checkinText = (r) => `${r.message}\n${r.person.code} · Leader: ${r.person.leader || '—'} · Department: ${r.person.department || '—'} · Attended: ${r.count} time(s)`;

// Follow-up form shared by the follow-up page and the profile page
function followupModal(person, after) {
  modal('Record follow-up: ' + person.name, `<label>What did you do?</label><select class="field" id="fu-kind">${options([['call', 'Phone call'], ['message', 'Message sent'], ['visit', 'Physical visit'], ['note', 'Note only']], 'call')}</select>
    <label>Status</label><select class="field" id="fu-status">${options(Object.entries(STATUS_TEXT), 'contacted')}</select>
    <label>Notes</label><textarea class="field" id="fu-notes" rows="4" maxlength="2000"></textarea>`, 'Save follow-up',
    async () => { const r = await api(`/api/people/${person.id}/followups`, { kind: $('fu-kind').value, status: $('fu-status').value, notes: $('fu-notes').value }); after?.(); return r; });
}
