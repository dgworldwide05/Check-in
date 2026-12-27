const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const cron = require('node-cron');
const db = require('./db');
const { sendBirthdayEmailIfAny, MONTH_NAMES } = require('./mailer');
const { ensureLeaderSchema } = require('./db-init');

const upgrade = require('./upgrade');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(upgrade.auth);
app.use(['/checkin'], upgrade.autoConvert);
upgrade.routes(app);
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Leaders ----------

// Every way a Ghana number can be written ("0244123456", "+233244123456", "233244123456")
// so a member is found no matter how the number was typed at sign-up or check-in.
function phoneVariants(raw) {
  const p = (raw || '').trim().replace(/\s+/g, '');
  let local = p;
  if (/^\+233\d{9}$/.test(p)) local = '0' + p.slice(4);
  else if (/^233\d{9}$/.test(p)) local = '0' + p.slice(3);
  const variants = new Set([p, local]);
  if (/^0\d{9}$/.test(local)) variants.add('+233' + local.slice(1));
  return [...variants].filter(Boolean);
}

// A member row together with the name of their assigned leader (null if none yet).
const MEMBER_WITH_LEADER_BY_PHONE =
  'SELECT m.*, l.name AS leader FROM members m LEFT JOIN leaders l ON l.id = m.leader_id WHERE m.phone IN (?)';

const sameName = (a, b) => (a || '').trim().replace(/\s+/g, ' ').toLowerCase() === (b || '').trim().replace(/\s+/g, ' ').toLowerCase();

// Create a new leader (appears in every Leader dropdown straight away)
app.post('/leaders', (req, res) => {
  const name = (req.body.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) return res.json({ success: false, message: 'Please enter the leader\'s name' });
  if (name.length > 100) return res.json({ success: false, message: 'That name is too long' });
  db.query('SELECT id, name FROM leaders WHERE LOWER(name) = LOWER(?)', [name], (err, rows) => {
    if (err) return res.json({ success: false, message: 'Error checking leaders' });
    if (rows.length > 0) return res.json({ success: false, message: `${rows[0].name} is already a leader.` });
    db.query('INSERT INTO leaders (name) VALUES (?)', [name], (ierr, result) => {
      if (ierr) {
        if (ierr.code === 'ER_DUP_ENTRY') return res.json({ success: false, message: 'That leader already exists.' });
        return res.json({ success: false, message: 'Error saving leader' });
      }
      res.json({ success: true, leader: { id: result.insertId, name }, message: `${name} added as a leader.` });
    });
  });
});

// Move a member to a different leader (changes only that person's leader)
app.put('/members/:id/leader', (req, res) => {
  const memberId = parseInt(req.params.id, 10);
  const leaderId = parseInt(req.body.leaderId, 10);
  if (!memberId || !leaderId) return res.json({ success: false, message: 'Please choose a leader' });
  db.query('SELECT id, name FROM leaders WHERE id = ?', [leaderId], (err, lrows) => {
    if (err) return res.json({ success: false, message: 'Error checking leader' });
    if (lrows.length === 0) return res.json({ success: false, message: 'Selected leader was not found' });
    db.query('UPDATE members SET leader_id = ? WHERE id = ?', [leaderId, memberId], (uerr, result) => {
      if (uerr) return res.json({ success: false, message: 'Error saving leader' });
      if (!result.affectedRows) return res.json({ success: false, message: 'Member not found' });
      res.json({ success: true, leader: lrows[0].name, message: `Leader changed to ${lrows[0].name}.` });
    });
  });
});

// Delete a member record. Past attendance rows are kept (they hold their own copy of
// name/phone), so attendance totals and history don't change.
app.delete('/members/:id', (req, res) => {
  const memberId = parseInt(req.params.id, 10);
  if (!memberId) return res.json({ success: false, message: 'Member not found' });
  db.query('SELECT name FROM members WHERE id = ?', [memberId], (err, rows) => {
    if (err) return res.json({ success: false, message: 'Error finding member' });
    if (rows.length === 0) return res.json({ success: false, message: 'Member not found' });
    db.query('DELETE FROM members WHERE id = ?', [memberId], (derr) => {
      if (derr) return res.json({ success: false, message: 'Error deleting member' });
      res.json({ success: true, message: `${rows[0].name} was deleted.` });
    });
  });
});

// List of existing leaders (feeds the Leader dropdowns)
app.get('/leaders', (req, res) => {
  db.query('SELECT id, name FROM leaders ORDER BY id ASC', (err, results) => {
    if (err) return res.json([]);
    res.json(results);
  });
});

// Generate QR code for the check-in page link
app.get('/qrcode', async (req, res) => {
  try {
    // Builds the URL automatically from whatever domain is serving this request —
    // works on Render's URL, your own custom domain, or localhost, with no manual editing.
    const url = `${req.protocol}://${req.get('host')}/checkin.html`;
    const qr = await QRCode.toDataURL(url);
    res.json({ qr, url });
  } catch (err) {
    res.json({ error: 'Failed to generate QR code' });
  }
});

// Generate a QR code that encodes a member's phone number (so they can scan instead of typing)
app.get('/qrcode/member/:phone', async (req, res) => {
  try {
    const qr = await QRCode.toDataURL(req.params.phone.trim());
    res.json({ qr });
  } catch (err) {
    res.json({ error: 'Failed to generate phone QR code' });
  }
});

// Submit attendance (first-time signup) — creates a member record keyed by phone number
app.post('/checkin', (req, res) => {
  const { name, phone, type, departments, birthdayDay, birthdayMonth, location, leaderId } = req.body;
  const deptList = Array.isArray(departments) ? departments : (departments ? [departments] : []);
  if (deptList.includes('None') && deptList.length > 1) {
    return res.json({ success: false, message: '"None" cannot be combined with other departments' });
  }
  if (deptList.length > 3) {
    return res.json({ success: false, message: 'You can select up to 3 departments only' });
  }
  const dept = deptList.join(', ');
  const bDay = birthdayDay ? parseInt(birthdayDay, 10) : null;
  const bMonth = birthdayMonth ? parseInt(birthdayMonth, 10) : null;
  const loc = (location || '').trim() || null;
  const date = new Date().toISOString().split('T')[0];

  if (!name || !phone) return res.json({ success: false, message: 'Name and phone number are required' });
  if (!loc) return res.json({ success: false, message: 'Please tell us where you stay' });

  db.query(MEMBER_WITH_LEADER_BY_PHONE, [phoneVariants(phone)], (err, existing) => {
    if (err) return res.json({ success: false, message: 'Error checking member record' });

    if (existing.length > 0) {
      const member = existing[0];
      return db.query(
        'SELECT * FROM attendance WHERE phone = ? AND date = ?',
        [member.phone, date],
        (checkErr, already) => {
          if (checkErr) return res.json({ success: false, message: 'Error checking attendance' });
          if (already.length > 0) {
            return res.json({
              success: true,
              message: 'You are already checked in today!',
              phone: member.phone,
              leader: member.leader || null,
              alreadyRegistered: true,
              alreadyCheckedIn: true
            });
          }

          db.query(
            'INSERT INTO attendance (name, phone, type, department, birthday_day, birthday_month, location, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [member.name, member.phone, member.type, member.department, member.birthday_day, member.birthday_month, member.location, date],
            (err2) => {
              if (err2) {
                // ER_DUP_ENTRY: the unique (phone, date) constraint caught a
                // near-simultaneous duplicate request that slipped past the check above.
                if (err2.code === 'ER_DUP_ENTRY') {
                  return res.json({
                    success: true,
                    message: 'You are already checked in today!',
                    phone: member.phone,
                    leader: member.leader || null,
                    alreadyRegistered: true,
                    alreadyCheckedIn: true
                  });
                }
                return res.json({ success: false, message: 'Error saving attendance' });
              }
              res.json({
                success: true,
                message: 'Welcome back! This phone number is already registered.',
                phone: member.phone,
                leader: member.leader || null,
                alreadyRegistered: true,
                alreadyCheckedIn: false
              });
            }
          );
        }
      );
    }

    // First-time person: save them (with their leader, if one was chosen) and check them in.
    const insertNewMember = (leaderRow) => {
      const leaderName = leaderRow ? leaderRow.name : null;
      db.query(
        'INSERT INTO members (name, phone, type, department, birthday_day, birthday_month, location, leader_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [name, phone, type, dept, bDay, bMonth, loc, leaderRow ? leaderRow.id : null],
        (err2) => {
          if (err2) {
            console.error('INSERT INTO members failed:', err2.code, err2.sqlMessage || err2.message);
            return res.json({ success: false, message: 'Error saving member record' });
          }

          db.query(
            'INSERT INTO attendance (name, phone, type, department, birthday_day, birthday_month, location, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [name, phone, type, dept, bDay, bMonth, loc, date],
            (err3) => {
              if (err3) {
                if (err3.code === 'ER_DUP_ENTRY') {
                  return res.json({
                    success: true,
                    message: 'You are already checked in today!',
                    phone,
                    leader: leaderName,
                    alreadyRegistered: false,
                    alreadyCheckedIn: true
                  });
                }
                console.error('INSERT INTO attendance failed:', err3.code, err3.sqlMessage || err3.message);
                return res.json({ success: false, message: 'Error saving attendance' });
              }
              res.json({
                success: true,
                message: 'Attendance recorded!',
                phone,
                leader: leaderName,
                alreadyRegistered: false
              });
            }
          );
        }
      );
    };

    const wantedLeader = parseInt(leaderId, 10) || null;
    if (!wantedLeader) return insertNewMember(null);
    db.query('SELECT id, name FROM leaders WHERE id = ?', [wantedLeader], (lerr, lrows) => {
      if (lerr) return res.json({ success: false, message: 'Error checking leader' });
      if (lrows.length === 0) return res.json({ success: false, message: 'Selected leader was not found' });
      insertNewMember(lrows[0]);
    });
  });
});

// Look up a member by their phone number (used to show "Welcome back, name" before confirming)
app.get('/member/:phone', (req, res) => {
  const phone = req.params.phone.trim();
  db.query(MEMBER_WITH_LEADER_BY_PHONE, [phoneVariants(phone)], (err, results) => {
    if (err) return res.json({ success: false, message: 'Lookup failed' });
    if (results.length === 0) return res.json({ success: false, message: 'Phone number not found' });
    const m = results[0];
    res.json({
      success: true,
      name: m.name,
      phone: m.phone,
      type: m.type,
      department: m.department,
      birthdayDay: m.birthday_day,
      birthdayMonth: m.birthday_month,
      location: m.location,
      leader: m.leader || null
    });
  });
});

// Optional leaderId on a returning check-in: only used when that person has NO leader
// yet (it fills the gap and is saved). A leader they already have is never changed here.
function assignLeaderIfMissing(req, res, next) {
  const wantedLeader = parseInt(req.body.leaderId, 10) || null;
  const phone = (req.body.phone || '').trim();
  if (!wantedLeader || !phone) return next();
  db.query('SELECT id, leader_id FROM members WHERE phone IN (?)', [phoneVariants(phone)], (err, rows) => {
    if (err || rows.length === 0 || rows[0].leader_id) return next();
    db.query('SELECT id FROM leaders WHERE id = ?', [wantedLeader], (lerr, lrows) => {
      if (lerr || lrows.length === 0) return next();
      db.query('UPDATE members SET leader_id = ? WHERE id = ? AND leader_id IS NULL', [wantedLeader, rows[0].id], () => next());
    });
  });
}

// Returning member check-in — just the phone number, no re-entering details
app.post('/checkin/id', assignLeaderIfMissing, (req, res) => {
  const phone = (req.body.phone || '').trim();
  if (!phone) return res.json({ success: false, message: 'Please enter your phone number' });

  db.query(MEMBER_WITH_LEADER_BY_PHONE, [phoneVariants(phone)], (err, results) => {
    if (err) return res.json({ success: false, message: 'Error looking up phone number' });
    if (results.length === 0) return res.json({ success: false, message: 'Phone number not found. Please sign up first.' });

    const member = results[0];
    const date = new Date().toISOString().split('T')[0];

    db.query(
      'SELECT * FROM attendance WHERE phone = ? AND date = ?',
      [member.phone, date],
      (err2, already) => {
        if (err2) return res.json({ success: false, message: 'Error checking attendance' });
        if (already.length > 0) {
          return res.json({
            success: true,
            message: 'You are already checked in today!',
            name: member.name,
            leader: member.leader || null,
            alreadyCheckedIn: true
          });
        }

        db.query(
          'INSERT INTO attendance (name, phone, type, department, birthday_day, birthday_month, location, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [member.name, member.phone, member.type, member.department, member.birthday_day, member.birthday_month, member.location, date],
          (err3) => {
            if (err3) {
              if (err3.code === 'ER_DUP_ENTRY') {
                return res.json({
                  success: true,
                  message: 'You are already checked in today!',
                  name: member.name,
                  leader: member.leader || null,
                  alreadyCheckedIn: true
                });
              }
              return res.json({ success: false, message: 'Error saving attendance' });
            }
            res.json({
              success: true,
              message: 'Checked in successfully!',
              name: member.name,
              leader: member.leader || null,
              alreadyCheckedIn: false
            });
          }
        );
      }
    );
  });
});

// Get attendance by date (defaults to today)
app.get('/attendance', (req, res) => {
  const date = req.query.date || new Date().toISOString().split('T')[0];
  db.query(
    // Leader comes from the member's saved record (matched on phone), so past
    // attendance rows show the leader too without any change to attendance data.
    `SELECT a.*, l.name AS leader
     FROM attendance a
     LEFT JOIN members m ON m.phone = a.phone
     LEFT JOIN leaders l ON l.id = m.leader_id
     WHERE a.date = ?
     ORDER BY a.id DESC`,
    [date],
    (err, results) => {
      if (err) return res.json([]);
      res.json(results);
    }
  );
});

// Get attendance stats by date (defaults to today)
app.get('/attendance/stats', (req, res) => {
  const date = req.query.date || new Date().toISOString().split('T')[0];
  db.query(
    `SELECT 
      COUNT(*) as total,
      SUM(type = 'member') as members,
      SUM(type = 'visitor') as visitors
     FROM attendance WHERE date = ?`,
    [date],
    (err, results) => {
      if (err) return res.json({});
      res.json(results[0]);
    }
  );
});

// Get all members (full member list, not tied to a specific date)
app.get('/members', (req, res) => {
  db.query(
    `SELECT m.*, l.name AS leader
     FROM members m LEFT JOIN leaders l ON l.id = m.leader_id
     ORDER BY m.name ASC`,
    (err, results) => {
      if (err) return res.json([]);
      res.json(results);
    }
  );
});

// Register a person (no check-in) and assign them to an existing leader.
// Someone already in the system only needs their phone number + a leader.
// A brand-new number also needs a name (location, birthday, department are optional).
// Members must have a leader; visitors may optionally have one.
app.post('/members', (req, res) => {
  const { name, phone, type, departments, birthdayDay, birthdayMonth, location, leaderId } = req.body;
  const cleanName = (name || '').trim().replace(/\s+/g, ' ');
  const cleanPhone = (phone || '').trim();
  const memberType = type === 'visitor' ? 'visitor' : 'member';
  const loc = (location || '').trim() || null;
  const deptList = memberType === 'visitor' ? [] : (Array.isArray(departments) ? departments : (departments ? [departments] : []));
  const bDay = birthdayDay ? parseInt(birthdayDay, 10) : null;
  const bMonth = birthdayMonth ? parseInt(birthdayMonth, 10) : null;
  const wantedLeader = parseInt(leaderId, 10) || null;

  if (!cleanPhone) return res.json({ success: false, message: 'Please enter a phone number' });
  if (!/^(\+233|0)[0-9]{9}$/.test(cleanPhone)) return res.json({ success: false, message: 'Please enter a valid Ghana phone number' });

  const finish = (leaderRow) => {
    db.query(MEMBER_WITH_LEADER_BY_PHONE, [phoneVariants(cleanPhone)], (err, existing) => {
      if (err) return res.json({ success: false, message: 'Error checking member record' });

      // ----- Already in the system: only the leader is needed -----
      if (existing.length > 0) {
        const m = existing[0];
        if (cleanName && !sameName(m.name, cleanName)) {
          return res.json({ success: false, message: `This phone number is already registered to ${m.name}.` });
        }
        if (m.leader) {
          return res.json({ success: false, message: leaderRow && leaderRow.name === m.leader
            ? `${m.name} is already under ${m.leader}.`
            : `${m.name} already has a leader (${m.leader}). To change it, use Change on the All Members page.` });
        }
        if (!leaderRow) return res.json({ success: false, message: `${m.name} is already registered. Choose a leader to assign them.` });
        return db.query('UPDATE members SET leader_id = ? WHERE id = ? AND leader_id IS NULL', [leaderRow.id, m.id], (uerr) => {
          if (uerr) return res.json({ success: false, message: 'Error saving leader' });
          res.json({ success: true, assigned: true, name: m.name, phone: m.phone, leader: leaderRow.name,
            message: `${m.name} was already registered - now assigned to ${leaderRow.name}.` });
        });
      }

      // ----- New number: validate the extra details, then register -----
      if (!cleanName) return res.json({ success: false, message: 'Please enter their name' });
      if (!/^[a-zA-Z\s]+$/.test(cleanName)) return res.json({ success: false, message: 'Please enter a valid name (letters only)' });
      if (deptList.includes('None') && deptList.length > 1) {
        return res.json({ success: false, message: '"None" cannot be combined with other departments' });
      }
      if (deptList.length > 3) return res.json({ success: false, message: 'You can select up to 3 departments only' });
      if (memberType === 'member' && !leaderRow) return res.json({ success: false, message: 'Please choose a leader' });
      if ((bDay && (bDay < 1 || bDay > 31)) || (bMonth && (bMonth < 1 || bMonth > 12))) {
        return res.json({ success: false, message: 'Please enter a valid birthday' });
      }

      db.query(
        'INSERT INTO members (name, phone, type, department, birthday_day, birthday_month, location, leader_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [cleanName, cleanPhone, memberType, deptList.join(', '), bDay, bMonth, loc, leaderRow ? leaderRow.id : null],
        (ierr) => {
          if (ierr) {
            if (ierr.code === 'ER_DUP_ENTRY') return res.json({ success: false, message: 'This phone number is already registered.' });
            console.error('INSERT INTO members failed:', ierr.code, ierr.sqlMessage || ierr.message);
            return res.json({ success: false, message: 'Error saving member record' });
          }
          res.json({ success: true, assigned: false, name: cleanName, phone: cleanPhone, leader: leaderRow ? leaderRow.name : null,
            message: leaderRow ? `${cleanName} added under ${leaderRow.name}.` : `${cleanName} added.` });
        }
      );
    });
  };

  if (!wantedLeader) return finish(null);
  db.query('SELECT id, name FROM leaders WHERE id = ?', [wantedLeader], (lerr, lrows) => {
    if (lerr) return res.json({ success: false, message: 'Error checking leader' });
    if (lrows.length === 0) return res.json({ success: false, message: 'Selected leader was not found' });
    finish(lrows[0]);
  });
});

// Monthly attendance report: who came, how often, and who was consistent.
// A "service day" is any date in the month that has at least one check-in.
// Status is worked out against ALL service days in the month:
//   every  = came to every service day      consistent = came to 75% or more (but not all)
//   occasional = came at least once, under 75%    none = registered member who never came
const CONSISTENT_THRESHOLD = 0.75;
app.get('/reports/monthly', (req, res) => {
  const now = new Date();
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '')
    ? req.query.month
    : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const [y, m] = month.split('-').map(Number);
  const start = `${month}-01`;
  const end = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;

  db.query(
    `SELECT a.phone, a.name, a.type, DATE_FORMAT(a.date, '%Y-%m-%d') AS d
     FROM attendance a WHERE a.date >= ? AND a.date < ? ORDER BY a.date ASC`,
    [start, end],
    (err, att) => {
      if (err) return res.json({ success: false, message: 'Could not load the report' });
      db.query(
        `SELECT m.phone, m.name, m.type, l.name AS leader, DATE_FORMAT(m.created_at, '%Y-%m-%d') AS joined
         FROM members m LEFT JOIN leaders l ON l.id = m.leader_id`,
        (err2, members) => {
          if (err2) return res.json({ success: false, message: 'Could not load the report' });

          const serviceDates = [...new Set(att.map(r => r.d))].sort();
          const byPhone = new Map(); // phone -> Set of dates
          const attName = new Map();
          att.forEach(r => {
            if (!byPhone.has(r.phone)) byPhone.set(r.phone, new Set());
            byPhone.get(r.phone).add(r.d);
            attName.set(r.phone, { name: r.name, type: r.type });
          });

          if (serviceDates.length === 0) {
            return res.json({ success: true, month, serviceDates, threshold: CONSISTENT_THRESHOLD, people: [] });
          }

          const people = [];
          const seen = new Set();
          members.forEach(mm => {
            seen.add(mm.phone);
            const dates = [...(byPhone.get(mm.phone) || [])].sort();
            // Someone registered after this month ended can't have missed it
            if (dates.length === 0 && (mm.type !== 'member' || mm.joined >= end)) return;
            people.push({ name: mm.name, phone: mm.phone, type: mm.type, leader: mm.leader || null, dates });
          });
          // People who attended but are no longer in the members list (e.g. deleted)
          byPhone.forEach((set, phone) => {
            if (seen.has(phone)) return;
            const info = attName.get(phone) || {};
            people.push({ name: info.name || phone, phone, type: info.type || 'member', leader: null, dates: [...set].sort() });
          });

          const total = serviceDates.length;
          people.forEach(p => {
            p.attended = p.dates.length;
            p.rate = total ? p.attended / total : 0;
            p.status = p.attended === 0 ? 'none'
              : p.attended === total ? 'every'
              : p.rate >= CONSISTENT_THRESHOLD ? 'consistent' : 'occasional';
          });
          people.sort((a, b) => b.attended - a.attended || a.name.localeCompare(b.name));

          res.json({ success: true, month, serviceDates, threshold: CONSISTENT_THRESHOLD, people });
        }
      );
    }
  );
});

// Get all distinct dates that have attendance records
app.get('/attendance/dates', (req, res) => {
  db.query(
    'SELECT DISTINCT date FROM attendance ORDER BY date DESC',
    (err, results) => {
      if (err) return res.json([]);
      res.json(results.map(r => r.date));
    }
  );
});

// Get everyone whose birthday is today (or a given day/month via query params)
function getBirthdayPeople(day, month) {
  return new Promise((resolve, reject) => {
    db.query(
      'SELECT * FROM members WHERE birthday_day = ? AND birthday_month = ? ORDER BY name ASC',
      [day, month],
      (err, results) => {
        if (err) return reject(err);
        resolve(results);
      }
    );
  });
}

app.get('/birthdays/today', async (req, res) => {
  const now = new Date();
  const day = now.getDate();
  const month = now.getMonth() + 1;
  try {
    const people = await getBirthdayPeople(day, month);
    res.json(people);
  } catch (err) {
    res.json([]);
  }
});

// Triggers today's birthday email. Protected by a shared secret so randoms
// on the internet can't spam your inbox. Call this from an external daily
// scheduler (e.g. cron-job.org) as a reliable backup to the in-app cron below —
// useful because Render's free tier can put the app to sleep, which would
// skip the in-app cron if nothing else is waking the server up.
app.get('/birthdays/send-today', async (req, res) => {
  if (!process.env.BIRTHDAY_CRON_SECRET || req.query.token !== process.env.BIRTHDAY_CRON_SECRET) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const now = new Date();
  const day = now.getDate();
  const month = now.getMonth() + 1;
  const dateLabel = now.toLocaleDateString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  try {
    const people = await getBirthdayPeople(day, month);
    const result = await sendBirthdayEmailIfAny(people, dateLabel);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to send birthday email', error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
ensureLeaderSchema()
  .then(upgrade.ensureSchema)
  .catch((err) => console.error('Leader schema check failed (run migrations/001_add_leaders.sql):', err.message))
  .then(() => app.listen(PORT, () => {
  console.log('Church attendance server running on port ' + PORT);

  // In-app daily scheduler — runs at BIRTHDAY_EMAIL_TIME, default "06:00".
  // Accepts 24h "HH:mm" (e.g. "06:00") or 12h "H:mm AM/PM" (e.g. "6:00 AM").
  // Falls back safely to 06:00 and logs a warning instead of crashing the
  // whole server if the value is invalid — a bad env var should never take
  // check-ins down.
  function parseEmailTime(raw) {
    const fallback = { hh: 6, mm: 0 };
    if (!raw) return fallback;
    const match = raw.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?$/);
    if (!match) {
      console.warn(`BIRTHDAY_EMAIL_TIME "${raw}" is not valid (use "HH:mm" like "06:00" or "6:00 AM"). Falling back to 06:00.`);
      return fallback;
    }
    let hh = Number(match[1]);
    const mm = Number(match[2]);
    const ampm = match[3] ? match[3].toUpperCase() : null;
    if (ampm === 'PM' && hh < 12) hh += 12;
    if (ampm === 'AM' && hh === 12) hh = 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      console.warn(`BIRTHDAY_EMAIL_TIME "${raw}" is out of range. Falling back to 06:00.`);
      return fallback;
    }
    return { hh, mm };
  }

  const { hh, mm } = parseEmailTime(process.env.BIRTHDAY_EMAIL_TIME);
  const cronExpr = `${mm} ${hh} * * *`;
  cron.schedule(cronExpr, async () => {
    const now = new Date();
    const day = now.getDate();
    const month = now.getMonth() + 1;
    const dateLabel = now.toLocaleDateString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    try {
      const people = await getBirthdayPeople(day, month);
      const result = await sendBirthdayEmailIfAny(people, dateLabel);
      console.log('Birthday email check:', result);
    } catch (err) {
      console.error('Birthday email check failed:', err.message);
    }
  }, { timezone: process.env.BIRTHDAY_TZ || 'Africa/Accra' });
  console.log(`Birthday email scheduled for ${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')} (${process.env.BIRTHDAY_TZ || 'Africa/Accra'})`);
}));
