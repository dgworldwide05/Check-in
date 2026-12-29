const { q } = require('../db');
const U = require('./util');

// Creates today's occurrence of any weekly service. A cancelled one stays cancelled.
async function ensureToday() {
  const d = U.today();
  await q(`INSERT IGNORE INTO services (name, service_date, start_time, expected, departments, schedule_id)
    SELECT name, ?, start_time, expected, departments, id FROM schedules WHERE active = 1 AND weekday = ?
      AND NOT EXISTS (SELECT 1 FROM services x WHERE x.service_date = ? AND x.legacy = 1)`, [d, U.weekday(d), d]);
}
async function todaysServices() {
  await ensureToday();
  return q("SELECT id, name, service_date, start_time FROM services WHERE service_date = ? AND status <> 'cancelled' ORDER BY start_time, id", [U.today()]);
}
module.exports = { ensureToday, todaysServices };
