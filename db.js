const mysql = require('mysql2/promise');

// All settings come from environment variables. No password is kept in the code.
// For local use, create a .env file (see .env.example) and run with `npm run dev`.
const useSsl = process.env.DB_SSL ? process.env.DB_SSL === 'true' : !!process.env.DB_HOST && !['localhost', '127.0.0.1'].includes(process.env.DB_HOST);

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'church_attendance',
  ssl: useSsl ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined,
  connectionLimit: 8,
  dateStrings: true,       // DATE/TIMESTAMP come back as plain strings (no timezone shifting)
  decimalNumbers: true
});
pool.on('connection', (c) => c.query("SET time_zone = '+00:00'"));

async function q(sql, params, conn) {
  const [rows] = await (conn || pool).query(sql, params);
  return rows;
}

async function tx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

module.exports = { pool, q, tx };
