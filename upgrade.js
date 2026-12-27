const crypto = require('crypto');
const db = require('./db');
const q = (s, p) => db.promise().query(s, p).then(r => r[0]);

// Server-side admin login. Only the check-in screen and what it needs stay public.
const PUBLIC = [/^GET \/(checkin\.html|logo[^/]*|leaders|member\/[^/]+|qrcode.*|birthdays\/send-today)$/i, /^POST \/checkin(\/id)?$/];
const hash = s => crypto.createHash('sha256').update(s).digest();
function auth(req, res, next) {
  if (PUBLIC.some(r => r.test(`${req.method} ${req.path}`))) return next();
  if (!process.env.ADMIN_PASSWORD) return res.status(503).send('Set ADMIN_PASSWORD on the server.');
  const [user, ...rest] = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString().split(':');
  if (user === 'admin' && crypto.timingSafeEqual(hash(rest.join(':')), hash(process.env.ADMIN_PASSWORD))) return next();
  res.set('WWW-Authenticate', 'Basic realm="Admin"').status(401).send('Login required');
}

async function ensureSchema() {
  for (const t of ['members', 'attendance'])
    await q(`CREATE TABLE IF NOT EXISTS ${t}_backup_v2 AS SELECT * FROM ${t}`);
  for (const [col, def] of [['member_id','VARCHAR(20) NULL UNIQUE'], ['dob','DATE NULL'], ['converted_at','DATETIME NULL'], ['converted_by','VARCHAR(20) NULL']]) {
    const have = await q('SHOW COLUMNS FROM members LIKE ?', [col]);
    if (!have.length) await q(`ALTER TABLE members ADD COLUMN ${col} ${def}`);
  }
  await q(`CREATE TABLE IF NOT EXISTS member_audit (id INT AUTO_INCREMENT PRIMARY KEY, member_pk INT, edited_by VARCHAR(20),
    field VARCHAR(30), old_value VARCHAR(255), new_value VARCHAR(255), at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await convertEligible();
}

const SET_MEMBER = "type='member', converted_at=NOW(), member_id=COALESCE(member_id, CONCAT('DG-', LPAD(id,5,'0'))), converted_by=?";
const convertEligible = () => q(`UPDATE members SET ${SET_MEMBER} WHERE type='visitor'
  AND (SELECT COUNT(DISTINCT a.date) FROM attendance a WHERE a.phone=members.phone) >= 4`, ['auto']);

// Runs the conversion after a check-in is saved, before the reply is sent
function autoConvert(req, res, next) {
  const send = res.json.bind(res);
  res.json = body => { convertEligible().catch(e => console.error('Conversion failed:', e.message)).then(() => send(body)); return res; };
  next();
}

function routes(app) {
  app.post('/members/:id/convert', async (req, res) => {
    try {
      const r = await q(`UPDATE members SET ${SET_MEMBER}, leader_id=COALESCE((SELECT id FROM leaders WHERE id=?), leader_id) WHERE id=? AND type='visitor'`,
        ['admin', req.body.leaderId || null, req.params.id]);
      res.json({ success: !!r.affectedRows, message: r.affectedRows ? 'Converted to member.' : 'That visitor was not found.' });
    } catch (e) { res.json({ success: false, message: 'Could not convert' }); }
  });

  app.put('/members/:id', async (req, res) => {
    const fail = message => res.json({ success: false, message });
    try {
      const [m] = await q("SELECT *, DATE_FORMAT(dob,'%Y-%m-%d') AS dob FROM members WHERE id=?", [req.params.id]);
      if (!m) return fail('Member not found');
      const t = k => String(req.body[k] || '').trim();
      const next = { name: t('name').replace(/\s+/g, ' '), phone: t('phone'), location: t('location') || null, dob: t('dob') || null };
      if (next.name.length < 2) return fail('Please enter the full name');
      if (!next.phone) return fail('Please enter a phone number');
      if (next.phone !== m.phone) {
        if (!/^(\+233|0)\d{9}$/.test(next.phone)) return fail('Please enter a valid Ghana phone number');
        const local = next.phone.replace(/^\+233/, '0');
        const dup = await q('SELECT name FROM members WHERE phone IN (?) AND id<>?', [[local, '+233' + local.slice(1), '233' + local.slice(1)], m.id]);
        if (dup.length) return fail(`That number already belongs to ${dup[0].name}`);
      }
      if (next.dob && (!/^\d{4}-\d\d-\d\d$/.test(next.dob) || isNaN(new Date(next.dob)) || new Date(next.dob) > new Date())) return fail('Please enter a valid date of birth');
      const [, month, day] = next.dob ? next.dob.split('-').map(Number) : [0, m.birthday_month, m.birthday_day];
      // One statement, so the member and their attendance history change together
      await q(`UPDATE members m LEFT JOIN attendance a ON a.phone=m.phone
        SET m.name=?, m.phone=?, m.location=?, m.dob=?, m.birthday_day=?, m.birthday_month=?, a.phone=?, a.name=? WHERE m.id=?`,
        [next.name, next.phone, next.location, next.dob, day, month, next.phone, next.name, m.id]);
      for (const k of Object.keys(next))
        if ((m[k] || null) !== next[k])
          await q('INSERT INTO member_audit (member_pk, edited_by, field, old_value, new_value) VALUES (?,?,?,?,?)', [m.id, 'admin', k, m[k], next[k]]);
      res.json({ success: true, message: 'Changes saved.' });
    } catch (e) { console.error(e.message); fail('Could not save changes'); }
  });
}
module.exports = { auth, ensureSchema, autoConvert, routes };
