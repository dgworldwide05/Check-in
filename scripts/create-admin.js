// Create an administrator, or reset the password of an existing account.
//   ADMIN_USERNAME=admin ADMIN_PASSWORD='long password' npm run create-admin
const { pool, q } = require('../db');
const { hashPassword } = require('../lib/auth');
(async () => {
  const username = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  if (!username) throw new Error('Set ADMIN_USERNAME and ADMIN_PASSWORD');
  const hash = await hashPassword(process.env.ADMIN_PASSWORD);
  await q(`INSERT INTO users (username, name, password_hash, role) VALUES (?, 'Administrator', ?, 'admin')
    ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), role = 'admin', active = 1`, [username, hash]);
  await q('DELETE s FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.username = ?', [username]);
  console.log(`Administrator "${username}" is ready.`);
  await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
