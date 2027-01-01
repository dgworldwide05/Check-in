const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { dump } = require('../lib/backup');

async function run() {
  const dir = process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const data = await dump();
  const file = path.join(dir, `backup-${data.takenAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  console.log('Backup written: ' + file);
  Object.entries(data.tables).forEach(([n, t]) => console.log(`  ${n}: ${t.rows.length} rows`));
  return file;
}
module.exports = run;
if (require.main === module) run().then(() => pool.end()).catch((e) => { console.error('Backup FAILED:', e.message); process.exit(1); });
