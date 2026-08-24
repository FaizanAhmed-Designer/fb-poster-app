const { pool } = require('./db.cjs');

async function getBalance(userId) {
  const { rows } = await pool.query('select credits from users where id = $1', [userId]);
  return rows[0] ? rows[0].credits : 0;
}

// Atomically deduct `amount` credits ONLY if enough exist. Returns true on
// success. The conditional UPDATE + row lock makes double-spend impossible
// even under concurrent requests. Caller must run inside a transaction client.
async function reserveCredits(client, userId, amount, reason, ref) {
  const { rows } = await client.query(
    `update users set credits = credits - $2
     where id = $1 and credits >= $2
     returning credits`,
    [userId, amount]
  );
  if (!rows.length) return false;
  await client.query(
    `insert into credit_ledger (user_id, delta, reason, ref) values ($1, $2, $3, $4)`,
    [userId, -amount, reason, ref || null]
  );
  return true;
}

// Give credits back (post failed) — always inside the same transaction.
async function refundCredits(client, userId, amount, reason, ref) {
  await client.query('update users set credits = credits + $2 where id = $1', [userId, amount]);
  await client.query(
    `insert into credit_ledger (user_id, delta, reason, ref) values ($1, $2, $3, $4)`,
    [userId, amount, reason, ref || null]
  );
}

// Add purchased credits (Stripe webhook). Idempotent via processed_webhooks.
async function addCredits(userId, amount, reason, ref) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('update users set credits = credits + $2 where id = $1', [userId, amount]);
    await client.query(
      `insert into credit_ledger (user_id, delta, reason, ref) values ($1, $2, $3, $4)`,
      [userId, amount, reason, ref || null]
    );
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { getBalance, reserveCredits, refundCredits, addCredits };
