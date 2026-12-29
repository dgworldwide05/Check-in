const crypto = require('crypto');
const { promisify } = require('util');
const { q } = require('../db');
const { AppError } = require('./util');

const scrypt = promisify(crypto.scrypt);
const ROLES = ['admin', 'officer', 'leader'];
const SESSION_HOURS = 12;
const COOKIE = 'dgw_session';

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new AppError('Passwords must be at least 8 characters');
  }
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function checkPassword(password, stored) {
  const [, salt, hex] = String(stored || '').split('$');
  if (!salt || !hex) return false;
  const key = await scrypt(String(password || '').slice(0, 200), Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(key, Buffer.from(hex, 'hex'));
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

// Simple in-memory limiter (the app runs as one instance).
function limiter(max, windowMs, message) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip + '|' + String(req.body?.username || '').toLowerCase();
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ success: false, message });
    list.push(now);
    hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    next();
  };
}

function readCookie(req) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([a-f0-9]{64})'));
  return m ? m[1] : null;
}
const cookieHeader = (req, value, maxAge) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`;

async function loadUser(req, res, next) {
  try {
    const token = readCookie(req);
    if (token) {
      const rows = await q(
        `SELECT u.id, u.username, u.name, u.role, u.leader_id FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP() AND u.active = 1`, [sha(token)]);
      req.user = rows[0] || null;
    }
    next();
  } catch (e) { next(e); }
}

// Permissions are enforced here, on the server, for every protected route.
const need = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Please sign in' });
  if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ success: false, message: 'You do not have permission to do that' });
  next();
};

async function login(req, res, username, password) {
  const [u] = await q('SELECT * FROM users WHERE username = ?', [String(username || '').trim().toLowerCase()]);
  const ok = await checkPassword(password, u?.password_hash || 'scrypt$00$' + '0'.repeat(128));
  if (!u || !ok || !u.active) throw new AppError('Wrong username or password', 401);
  const token = crypto.randomBytes(32).toString('hex');
  await q('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP()');
  await q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? HOUR))', [sha(token), u.id, SESSION_HOURS]);
  res.setHeader('Set-Cookie', cookieHeader(req, token, SESSION_HOURS * 3600));
  return { id: u.id, username: u.username, name: u.name, role: u.role };
}
async function logout(req, res) {
  const token = readCookie(req);
  if (token) await q('DELETE FROM sessions WHERE token_hash = ?', [sha(token)]);
  res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
}

module.exports = { ROLES, hashPassword, checkPassword, limiter, loadUser, need, login, logout };
