require("dotenv").config();
const db = require("./db");
const payments = require("./payments");

// Minimum payout unit in cents ($1.00 default, configurable per group via round_threshold)
const BASE_PAYOUT_CENTS = 100;

function log(groupSlug, message) {
  console.log(`[${new Date().toISOString()}] [${groupSlug}] ${message}`);
}

async function processGroup(group) {
  try {
    const { balance_cents, payout_index } = await db.getBalance(group.id);
    const payoutUnit = BASE_PAYOUT_CENTS * group.round_threshold;
    const rounds = Math.floor(balance_cents / payoutUnit);

    log(group.slug, `Balance: $${(balance_cents / 100).toFixed(2)} | Rounds: ${rounds}`);

    if (rounds === 0) {
      log(group.slug, "Insufficient funds");
      return;
    }

    const subscribers = await db.getSubscribers(group.id);
    if (subscribers.length === 0) {
      log(group.slug, "No subscribers");
      return;
    }

    const limit = Math.min(Math.floor(rounds / 2), subscribers.length);
    let index = payout_index;

    // Build payout map: subscriberId → { sub, units }
    const payoutMap = new Map();
    for (let i = 0; i < limit; i++) {
      const sub = subscribers[index % subscribers.length];
      const entry = payoutMap.get(sub.id) || { sub, units: 0 };
      entry.units += 1;
      payoutMap.set(sub.id, entry);
      index = (index + 1) % subscribers.length;
    }

    await db.setPayoutIndex(group.id, index);

    // Execute payouts
    for (const { sub, units } of payoutMap.values()) {
      const amountCents = payoutUnit * units;

      if (!sub.stripe_recipient_id) {
        log(group.slug, `SKIP ${sub.email} — no Stripe account linked`);
        continue;
      }

      log(group.slug, `Paying ${sub.email} $${(amountCents / 100).toFixed(2)}`);

      try {
        const { transferId } = await payments.sendPayout(
          sub.stripe_recipient_id,
          amountCents,
          group.id,
          sub.id
        );
        await db.deductFromBalance(group.id, amountCents);
        await db.logTransaction(group.id, sub.id, amountCents, transferId, "success");
        log(group.slug, `Paid ${sub.email} — transfer ${transferId}`);
      } catch (err) {
        await db.logTransaction(group.id, sub.id, amountCents, null, "failed");
        log(group.slug, `Failed ${sub.email}: ${err.message}`);
      }
    }
  } catch (err) {
    log(group.slug, `Monitor error: ${err.message}`);
  }
}

async function runCycle() {
  const { pool } = db;
  const { rows: groups } = await pool.query("SELECT * FROM groups");
  for (const group of groups) {
    await processGroup(group);
  }
}

function startMonitor(intervalMs = 60_000) {
  console.log(`[monitor] Starting — interval ${intervalMs / 1000}s`);
  runCycle();
  setInterval(runCycle, intervalMs);
}

module.exports = { startMonitor };
