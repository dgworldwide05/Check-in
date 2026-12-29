// Backs up first, then upgrades. If the backup fails, nothing is changed.
const { pool } = require('../db');
const backup = require('./backup');
const { migrate } = require('../lib/schema');
(async () => {
  console.log('Step 1 of 2: backing up...');
  await backup();
  console.log('Step 2 of 2: upgrading the database...');
  console.log(await migrate());
  console.log('Done.');
  await pool.end();
})().catch((e) => { console.error('Upgrade FAILED:', e.message); process.exit(1); });
