require("dotenv").config();

const MOCK = process.env.STRIPE_MOCK === "true";

// Lazily init Stripe so the app doesn't crash when mocking
let _stripe = null;
function stripe() {
  if (!_stripe) {
    const Stripe = require("stripe");
    _stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return _stripe;
}

function log(msg) {
  console.log(`[payments] ${msg}`);
}

// ── Donations (Stripe Payment Intents) ───────────────────────────────────────

/**
 * Create a Payment Intent for a donation.
 * Returns { clientSecret, paymentIntentId } for the frontend to confirm.
 */
async function createDonationIntent(groupId, amountCents) {
  if (MOCK) {
    const id = `pi_mock_${Date.now()}`;
    log(`MOCK createDonationIntent group=${groupId} amount=$${(amountCents / 100).toFixed(2)} → ${id}`);
    return { clientSecret: `${id}_secret_mock`, paymentIntentId: id };
  }

  const intent = await stripe().paymentIntents.create({
    amount: amountCents,
    currency: "usd",
    metadata: { groupId: String(groupId) },
    automatic_payment_methods: { enabled: true },
  });

  return { clientSecret: intent.client_secret, paymentIntentId: intent.id };
}

/**
 * Confirm a mock donation immediately (skips webhook flow).
 * In production, confirmDonation is triggered by the Stripe webhook.
 */
async function mockConfirmDonation(paymentIntentId) {
  if (!MOCK) throw new Error("mockConfirmDonation called in production mode");
  log(`MOCK confirmDonation ${paymentIntentId}`);
  return true;
}

// ── Payouts (Stripe Connect Transfers) ───────────────────────────────────────

/**
 * Send USD to a subscriber's connected Stripe account.
 * Returns { transferId } on success.
 */
async function sendPayout(subscriberStripeAccountId, amountCents, groupId, subscriberId) {
  if (MOCK) {
    const id = `tr_mock_${Date.now()}_${subscriberId}`;
    log(`MOCK payout → subscriber=${subscriberId} stripeAccount=${subscriberStripeAccountId} amount=$${(amountCents / 100).toFixed(2)} transferId=${id}`);
    return { transferId: id };
  }

  const transfer = await stripe().transfers.create({
    amount: amountCents,
    currency: "usd",
    destination: subscriberStripeAccountId,
    metadata: { groupId: String(groupId), subscriberId: String(subscriberId) },
  });

  return { transferId: transfer.id };
}

/**
 * Create a Stripe Connect onboarding link for a subscriber to link their bank/card.
 * In mock mode, returns a placeholder URL.
 */
async function createSubscriberOnboardingLink(email, returnUrl) {
  if (MOCK) {
    const accountId = `acct_mock_${Date.now()}`;
    log(`MOCK createSubscriberOnboardingLink email=${email} → accountId=${accountId}`);
    return { accountId, url: `${returnUrl}?mock_onboarding=1&account=${accountId}` };
  }

  const account = await stripe().accounts.create({
    type: "express",
    email,
    capabilities: { transfers: { requested: true } },
  });

  const link = await stripe().accountLinks.create({
    account: account.id,
    refresh_url: returnUrl,
    return_url: returnUrl,
    type: "account_onboarding",
  });

  return { accountId: account.id, url: link.url };
}

/**
 * Verify a Stripe webhook signature and return the event.
 */
function constructWebhookEvent(rawBody, signature) {
  return stripe().webhooks.constructEvent(
    rawBody,
    signature,
    process.env.STRIPE_WEBHOOK_SECRET
  );
}

module.exports = {
  MOCK,
  createDonationIntent,
  mockConfirmDonation,
  sendPayout,
  createSubscriberOnboardingLink,
  constructWebhookEvent,
};
