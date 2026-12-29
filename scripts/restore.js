const fs = require('fs');
const { pool } = require('../db');
const { restore } = require('../lib/backup');
(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: npm run restore -- backups/backup-....json');
  await restore(JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log('Restore complete.');
  await pool.end();
})().catch((e) => { console.error('Restore FAILED:', e.message); process.exit(1); });
