const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool } = require('./db.cjs');

const JWT_SECRET = process.env.JWT_SECRET || 'change-me';
const JWT_EXPIRES = process.env.JWT_EXPIRES || '30d';
const SIGNUP_FREE_CREDITS = Number(process.env.SIGNUP_FREE_CREDITS || 5);

function signToken(user) {
  return jwt.sign({ uid: user.id, email: user.email }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function signup(email, password) {
  email = normalizeEmail(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Valid email required');
  if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters');
  const hash = await bcrypt.hash(String(password), 12);
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query(
      `insert into users (email, password_hash, credits) values ($1, $2, $3)
       returning id, email, credits`,
      [email, hash, SIGNUP_FREE_CREDITS]
    );
    const user = rows[0];
    if (SIGNUP_FREE_CREDITS > 0) {
      await client.query(
        `insert into credit_ledger (user_id, delta, reason) values ($1, $2, 'signup_bonus')`,
        [user.id, SIGNUP_FREE_CREDITS]
      );
    }
    await client.query('commit');
    return { user, token: signToken(user) };
  } catch (e) {
    await client.query('rollback');
    if (e.code === '23505') throw new Error('Email already registered');
    throw e;
  } finally {
    client.release();
  }
}

async function login(email, password) {
  email = normalizeEmail(email);
  const { rows } = await pool.query('select * from users where email = $1', [email]);
  const user = rows[0];
  if (!user || !user.is_active) throw new Error('Invalid credentials');
  const ok = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!ok) throw new Error('Invalid credentials');
  return { user: { id: user.id, email: user.email, credits: user.credits }, token: signToken(user) };
}

// Express middleware — verifies Bearer JWT and loads a fresh user row.
async function authMiddleware(req, res, next) {
  try {
    const h = String(req.headers.authorization || '');
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m) return res.status(401).json({ error: 'Missing token' });
    const payload = jwt.verify(m[1], JWT_SECRET);
    const { rows } = await pool.query('select id, email, credits, is_active from users where id = $1', [payload.uid]);
    if (!rows[0] || !rows[0].is_active) return res.status(401).json({ error: 'Invalid token' });
    req.user = rows[0];
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

module.exports = { signup, login, authMiddleware, signToken };
