require("dotenv").config();
const { Pool } = require("pg");

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initialize() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS groups (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT,
      stripe_account_id TEXT,
      round_threshold INTEGER NOT NULL DEFAULT 1,
      admin_password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS subscribers (
      id SERIAL PRIMARY KEY,
      group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      stripe_recipient_id TEXT,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(group_id, email),
      UNIQUE(group_id, phone)
    );

    CREATE TABLE IF NOT EXISTS donations (
      id SERIAL PRIMARY KEY,
      group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
      amount_cents INTEGER NOT NULL,
      stripe_payment_intent_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
      subscriber_id INTEGER REFERENCES subscribers(id) ON DELETE SET NULL,
      amount_cents INTEGER NOT NULL,
      stripe_transfer_id TEXT,
      status TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS group_balance (
      group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
      balance_cents INTEGER NOT NULL DEFAULT 0,
      payout_index INTEGER NOT NULL DEFAULT 0
    );
  `);
}

// ── Groups ──────────────────────────────────────────────────────────────────

async function createGroup(name, slug, description, adminPasswordHash, roundThreshold = 1) {
  const res = await pool.query(
    `INSERT INTO groups (name, slug, description, admin_password_hash, round_threshold)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [name, slug, description, adminPasswordHash, roundThreshold]
  );
  await pool.query(
    `INSERT INTO group_balance (group_id, balance_cents, payout_index) VALUES ($1, 0, 0)`,
    [res.rows[0].id]
  );
  return res.rows[0];
}

async function getGroupBySlug(slug) {
  const res = await pool.query(`SELECT * FROM groups WHERE slug = $1`, [slug]);
  return res.rows[0] || null;
}

async function getAllGroups() {
  const res = await pool.query(
    `SELECT g.id, g.name, g.slug, g.description, g.created_at, b.balance_cents
     FROM groups g
     LEFT JOIN group_balance b ON g.id = b.group_id
     ORDER BY g.created_at DESC`
  );
  return res.rows;
}

async function updateGroupStripeAccount(groupId, stripeAccountId) {
  await pool.query(
    `UPDATE groups SET stripe_account_id = $1 WHERE id = $2`,
    [stripeAccountId, groupId]
  );
}

// ── Subscribers ──────────────────────────────────────────────────────────────

async function addSubscriber(groupId, email, phone, stripeRecipientId = null, note = "") {
  const res = await pool.query(
    `INSERT INTO subscribers (group_id, email, phone, stripe_recipient_id, note)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [groupId, email, phone, stripeRecipientId, note]
  );
  return res.rows[0];
}

async function removeSubscriber(groupId, subscriberId) {
  await pool.query(
    `DELETE FROM subscribers WHERE id = $1 AND group_id = $2`,
    [subscriberId, groupId]
  );
}

async function getSubscribers(groupId) {
  const res = await pool.query(
    `SELECT * FROM subscribers WHERE group_id = $1 ORDER BY created_at ASC`,
    [groupId]
  );
  return res.rows;
}

async function findDuplicateSubscriber(groupId, email, phone) {
  const res = await pool.query(
    `SELECT * FROM subscribers WHERE group_id = $1 AND (email = $2 OR phone = $3) LIMIT 1`,
    [groupId, email, phone]
  );
  return res.rows[0] || null;
}

async function updateSubscriberStripeId(subscriberId, stripeRecipientId) {
  await pool.query(
    `UPDATE subscribers SET stripe_recipient_id = $1 WHERE id = $2`,
    [stripeRecipientId, subscriberId]
  );
}

// ── Balance & payout index ───────────────────────────────────────────────────

async function getBalance(groupId) {
  const res = await pool.query(
    `SELECT balance_cents, payout_index FROM group_balance WHERE group_id = $1`,
    [groupId]
  );
  return res.rows[0] || { balance_cents: 0, payout_index: 0 };
}

async function addToBalance(groupId, cents) {
  await pool.query(
    `UPDATE group_balance SET balance_cents = balance_cents + $1 WHERE group_id = $2`,
    [cents, groupId]
  );
}

async function deductFromBalance(groupId, cents) {
  await pool.query(
    `UPDATE group_balance SET balance_cents = balance_cents - $1 WHERE group_id = $2`,
    [cents, groupId]
  );
}

async function setPayoutIndex(groupId, index) {
  await pool.query(
    `UPDATE group_balance SET payout_index = $1 WHERE group_id = $2`,
    [index, groupId]
  );
}

// ── Donations ────────────────────────────────────────────────────────────────

async function recordDonation(groupId, amountCents, stripePaymentIntentId) {
  const res = await pool.query(
    `INSERT INTO donations (group_id, amount_cents, stripe_payment_intent_id, status)
     VALUES ($1,$2,$3,'pending') RETURNING *`,
    [groupId, amountCents, stripePaymentIntentId]
  );
  return res.rows[0];
}

async function confirmDonation(stripePaymentIntentId) {
  const res = await pool.query(
    `UPDATE donations SET status = 'confirmed'
     WHERE stripe_payment_intent_id = $1 RETURNING *`,
    [stripePaymentIntentId]
  );
  if (res.rows[0]) {
    await addToBalance(res.rows[0].group_id, res.rows[0].amount_cents);
  }
  return res.rows[0];
}

async function getRecentDonations(groupId, limit = 20) {
  const res = await pool.query(
    `SELECT * FROM donations WHERE group_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [groupId, limit]
  );
  return res.rows;
}

// ── Transactions ─────────────────────────────────────────────────────────────

async function logTransaction(groupId, subscriberId, amountCents, stripeTransferId, status) {
  await pool.query(
    `INSERT INTO transactions (group_id, subscriber_id, amount_cents, stripe_transfer_id, status)
     VALUES ($1,$2,$3,$4,$5)`,
    [groupId, subscriberId, amountCents, stripeTransferId, status]
  );
}

async function getRecentTransactions(groupId, limit = 50) {
  const res = await pool.query(
    `SELECT t.*, s.email FROM transactions t
     LEFT JOIN subscribers s ON t.subscriber_id = s.id
     WHERE t.group_id = $1 ORDER BY t.created_at DESC LIMIT $2`,
    [groupId, limit]
  );
  return res.rows;
}

module.exports = {
  initialize, pool,
  createGroup, getGroupBySlug, getAllGroups, updateGroupStripeAccount,
  addSubscriber, removeSubscriber, getSubscribers, findDuplicateSubscriber, updateSubscriberStripeId,
  getBalance, addToBalance, deductFromBalance, setPayoutIndex,
  recordDonation, confirmDonation, getRecentDonations,
  logTransaction, getRecentTransactions,
};
