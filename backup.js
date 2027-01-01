const { q } = require('../db');
// Full logical backup: every table's definition and rows. Login sessions are left out.
async function dump() {
  const out = { app: 'dwellers-gold-attendance', takenAt: new Date().toISOString(), tables: {} };
  const tables = await q("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
  for (const { t } of tables) {
    const [create] = await q(`SHOW CREATE TABLE \`${t}\``);
    out.tables[t] = { create: create['Create Table'], rows: t === 'sessions' ? [] : await q(`SELECT * FROM \`${t}\``) };
  }
  return out;
}
async function restore(data) {
  if (data?.app !== 'dwellers-gold-attendance') throw new Error('This file is not a backup made by this system');
  const existing = await q("SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()");
  if (existing[0].c) throw new Error('Restore needs an EMPTY database. Create a new one and point DB_NAME at it.');
  for (const [name, t] of Object.entries(data.tables)) {
    await q(t.create);
    for (let i = 0; i < t.rows.length; i += 500) {
      const chunk = t.rows.slice(i, i + 500);
      const cols = Object.keys(chunk[0]);
      await q(`INSERT INTO \`${name}\` (${cols.map((c) => `\`${c}\``).join(',')}) VALUES ?`, [chunk.map((r) => cols.map((c) => r[c]))]);
    }
  }
}
module.exports = { dump, restore };
