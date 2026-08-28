const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
});

async function ensureTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    )
  `);
}

async function saveSession(storageState) {
  await ensureTable();
  await pool.query(
    `INSERT INTO sessions (id, data, updated_at)
     VALUES ('linkedin', $1, now())
     ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()`,
    [storageState]
  );
}

async function loadSession() {
  await ensureTable();
  const res = await pool.query(`SELECT data FROM sessions WHERE id = 'linkedin'`);
  if (res.rows.length === 0) return null;
  return res.rows[0].data;
}

async function getSessionMeta() {
  await ensureTable();
  const res = await pool.query(`SELECT data, updated_at FROM sessions WHERE id = 'linkedin'`);
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  return {
    updated_at: row.updated_at,
    cookieCount: row.data?.cookies?.length ?? 0,
  };
}

module.exports = { saveSession, loadSession, getSessionMeta };