const { pool } = require('./db.cjs');
const { addCredits } = require('./credits.cjs');

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder');

// Map your Stripe Price IDs to the number of credits each pack grants.
// Create these products/prices in the Stripe dashboard and paste the ids here.
const CREDIT_PACKS = {
  [process.env.STRIPE_PRICE_100 || 'price_100']: 100,
  [process.env.STRIPE_PRICE_500 || 'price_500']: 500,
  [process.env.STRIPE_PRICE_1000 || 'price_1000']: 1000,
};

async function ensureCustomer(user) {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create({ email: user.email, metadata: { uid: user.id } });
  await pool.query('update users set stripe_customer_id = $2 where id = $1', [user.id, customer.id]);
  return customer.id;
}

function resolvePriceId(priceOrPack) {
  const packMap = {
    '100': process.env.STRIPE_PRICE_100 || 'price_100',
    '500': process.env.STRIPE_PRICE_500 || 'price_500',
    '1000': process.env.STRIPE_PRICE_1000 || 'price_1000',
  };
  return packMap[String(priceOrPack)] || priceOrPack;
}

function listPacks() {
  return Object.entries(CREDIT_PACKS).map(([priceId, credits]) => ({ priceId, credits }));
}

async function createCheckout(userId, priceOrPack) {
  const priceId = resolvePriceId(priceOrPack);
  if (!CREDIT_PACKS[priceId]) throw new Error('Unknown price');
  const { rows } = await pool.query('select id, email, stripe_customer_id from users where id = $1', [userId]);
  const user = rows[0];
  if (!user) throw new Error('User not found');
  const customerId = await ensureCustomer(user);
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: process.env.STRIPE_SUCCESS_URL || 'http://localhost:8090/billing/success',
    cancel_url: process.env.STRIPE_CANCEL_URL || 'http://localhost:8090/billing/cancel',
    metadata: { uid: user.id, priceId },
  });
  return { url: session.url };
}

function verifyWebhook(rawBody, signature) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || '';
  return stripe.webhooks.constructEvent(rawBody, signature, secret);
}

// Handle a verified Stripe event. Idempotent: an event id is processed once.
async function handleEvent(event) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const dup = await client.query(
      `insert into processed_webhooks (event_id) values ($1) on conflict do nothing returning event_id`,
      [event.id]
    );
    if (!dup.rows.length) { await client.query('commit'); return { duplicate: true }; }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback'); client.release(); throw e;
  }
  client.release();

  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const uid = s.metadata?.uid;
    const priceId = s.metadata?.priceId;
    const credits = CREDIT_PACKS[priceId];
    if (uid && credits) {
      await addCredits(uid, credits, 'stripe_purchase', s.id);
    }
  }
  return { ok: true };
}

module.exports = { createCheckout, verifyWebhook, handleEvent, CREDIT_PACKS, listPacks };
