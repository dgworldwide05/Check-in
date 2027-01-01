const crypto = require('crypto');
const { q } = require('../db');

const TZ = process.env.APP_TZ || 'Africa/Accra';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = (d) => new Date(d + 'T00:00:00Z').getUTCDay();
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(Date.parse(d)) && addDays(d, 0) === d;

// An error whose message is safe to show to the person using the system.
class AppError extends Error {
  constructor(message, status = 400, extra) { super(message); this.status = status; this.extra = extra; }
}

const clean = (s, max = 255) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').slice(0, max);
const int = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Ghana numbers: 0244123456, +233244123456 and 233244123456 are the same number.
function normalPhone(raw) {
  const p = String(raw || '').replace(/[\s-]+/g, '');
  if (/^\+?233\d{9}$/.test(p)) return '0' + p.slice(-9);
  return p;
}
function phoneVariants(raw) {
  const local = normalPhone(raw);
  if (!local) return [];
  return /^0\d{9}$/.test(local) ? [local, '+233' + local.slice(1), '233' + local.slice(1)] : [local];
}
const validPhone = (p) => /^0\d{9}$/.test(normalPhone(p));
const validName = (n) => /^[\p{L}][\p{L}\p{M} .'-]{1,99}$/u.test(n);
const sameName = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();

const MAX_DEPARTMENTS = 3;
async function cleanDepartments(input, conn) {
  const list = [...new Set((Array.isArray(input) ? input : String(input || '').split(',')).map((s) => clean(s, 80)).filter(Boolean))];
  if (!list.length) return '';
  if (list.includes('None') && list.length > 1) throw new AppError('"None" cannot be combined with other departments');
  if (list.length > MAX_DEPARTMENTS) throw new AppError('You can select up to 3 departments only');
  const known = new Set((await q('SELECT name FROM departments', [], conn)).map((r) => r.name));
  const bad = list.find((d) => d !== 'None' && !known.has(d));
  if (bad) throw new AppError(`Unknown department: ${bad}`);
  return list.join(', ');
}
const deptList = (s) => String(s || '').split(',').map((x) => x.trim()).filter((x) => x && x !== 'None');

async function audit(user, action, entity, entityId, details, conn) {
  await q('INSERT INTO audit_log (user_id, username, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)',
    [user?.id || null, user?.username || 'system', action, entity, entityId == null ? null : String(entityId), details ? JSON.stringify(details) : null], conn);
}

const randomCode = () => crypto.randomBytes(12).toString('hex');
const memberCode = (id) => 'DGW-M-' + String(id).padStart(5, '0');
const visitorCode = (id) => 'DGW-V-' + String(id).padStart(5, '0');

// Express helper: async handlers, errors turned into {success:false, message}
const handle = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (e) { next(e); }
};

module.exports = { TZ, today, addDays, weekday, isDate, AppError, clean, int, normalPhone, phoneVariants, validPhone, validName, sameName,
  cleanDepartments, deptList, audit, randomCode, memberCode, visitorCode, handle };
