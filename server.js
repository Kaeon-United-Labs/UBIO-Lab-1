require("dotenv").config();
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const path = require("path");
const db = require("./db");
const payments = require("./payments");
const { startMonitor } = require("./monitor");

const app = express();

// Raw body needed for Stripe webhook verification
app.use("/api/webhook", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));

// ── Auth middleware ────────────────────────────────────────────────────────────

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "No token" });
  try {
    req.admin = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateEmail(email) {
  const parts = email.split("@");
  return parts.length === 2 && parts[0].length > 0 && parts[1].includes(".");
}

function validatePhone(phone) {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 11;
}

function validateSlug(slug) {
  return /^[a-z0-9-]+$/.test(slug) && slug.length >= 3;
}

// ── Public: groups ────────────────────────────────────────────────────────────

app.get("/api/groups", async (req, res) => {
  try {
    const groups = await db.getAllGroups();
    res.json(groups.map(g => ({
      name: g.name,
      slug: g.slug,
      description: g.description,
      balance_usd: (g.balance_cents / 100).toFixed(2),
      created_at: g.created_at,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/groups/:slug", async (req, res) => {
  try {
    const group = await db.getGroupBySlug(req.params.slug);
    if (!group) return res.status(404).json({ error: "Group not found" });
    const { balance_cents } = await db.getBalance(group.id);
    res.json({
      name: group.name,
      slug: group.slug,
      description: group.description,
      balance_usd: (balance_cents / 100).toFixed(2),
      created_at: group.created_at,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Public: create group ──────────────────────────────────────────────────────

app.post("/api/groups", async (req, res) => {
  try {
    const { name, slug, description, password, round_threshold } = req.body;

    if (!name || !slug || !password)
      return res.status(400).json({ error: "name, slug, and password are required" });

    if (!validateSlug(slug))
      return res.status(400).json({ error: "Slug must be lowercase letters, numbers, and hyphens (min 3 chars)" });

    if (password.length < 8)
      return res.status(400).json({ error: "Password must be at least 8 characters" });

    const existing = await db.getGroupBySlug(slug);
    if (existing) return res.status(409).json({ error: "Slug already taken" });

    const hash = await bcrypt.hash(password, 12);
    const group = await db.createGroup(
      name, slug, description || "",
      hash, parseInt(round_threshold) || 1
    );

    res.json({ success: true, slug: group.slug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Public: subscribe ─────────────────────────────────────────────────────────

app.post("/api/groups/:slug/subscribe", async (req, res) => {
  try {
    const group = await db.getGroupBySlug(req.params.slug);
    if (!group) return res.status(404).json({ error: "Group not found" });

    const { email, phone, note } = req.body;

    if (!email || !phone)
      return res.status(400).json({ error: "Email and phone are required" });

    if (!validateEmail(email))
      return res.status(400).json({ error: "Invalid email" });

    if (!validatePhone(phone))
      return res.status(400).json({ error: "Invalid phone number" });

    const duplicate = await db.findDuplicateSubscriber(group.id, email, phone);
    if (duplicate)
      return res.status(409).json({ error: "Already subscribed with that email or phone" });

    // Create Stripe Connect onboarding so subscriber can link bank/card
    const returnUrl = `${req.protocol}://${req.get("host")}/onboarding-complete.html`;
    const { accountId, url: onboardingUrl } = await payments.createSubscriberOnboardingLink(
      email, returnUrl
    );

    const sub = await db.addSubscriber(group.id, email, phone, accountId, note || "");

    res.json({
      success: true,
      subscriberId: sub.id,
      // In mock mode the onboarding URL is a placeholder; in production redirect the user here
      onboardingUrl,
      mock: payments.MOCK,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Public: donate ────────────────────────────────────────────────────────────

app.post("/api/groups/:slug/donate", async (req, res) => {
  try {
    const group = await db.getGroupBySlug(req.params.slug);
    if (!group) return res.status(404).json({ error: "Group not found" });

    const { amount_cents } = req.body;
    if (!amount_cents || amount_cents < 100)
      return res.status(400).json({ error: "Minimum donation is $1.00" });

    const { clientSecret, paymentIntentId } = await payments.createDonationIntent(
      group.id, amount_cents
    );

    const donation = await db.recordDonation(group.id, amount_cents, paymentIntentId);

    // In mock mode: immediately confirm so balance updates without a real webhook
    if (payments.MOCK) {
      await payments.mockConfirmDonation(paymentIntentId);
      await db.confirmDonation(paymentIntentId);
    }

    res.json({
      success: true,
      donationId: donation.id,
      clientSecret, // frontend uses this with Stripe.js to confirm card payment
      mock: payments.MOCK,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Stripe webhook (production) ───────────────────────────────────────────────

app.post("/api/webhook", async (req, res) => {
  if (payments.MOCK) return res.json({ received: true });

  try {
    const sig = req.headers["stripe-signature"];
    const event = payments.constructWebhookEvent(req.body, sig);

    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object;
      await db.confirmDonation(pi.id);
    }

    res.json({ received: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Admin auth ────────────────────────────────────────────────────────────────

app.post("/api/groups/:slug/login", async (req, res) => {
  try {
    const group = await db.getGroupBySlug(req.params.slug);
    if (!group) return res.status(404).json({ error: "Group not found" });

    const valid = await bcrypt.compare(req.body.password, group.admin_password_hash);
    if (!valid) return res.status(401).json({ error: "Invalid password" });

    const token = jwt.sign(
      { groupId: group.id, slug: group.slug },
      process.env.JWT_SECRET,
      { expiresIn: "8h" }
    );

    res.json({ token, group: { name: group.name, slug: group.slug } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Admin: subscribers ────────────────────────────────────────────────────────

app.get("/api/admin/subscribers", authMiddleware, async (req, res) => {
  try {
    res.json(await db.getSubscribers(req.admin.groupId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/subscribers", authMiddleware, async (req, res) => {
  try {
    const { email, phone, note } = req.body;

    if (!email || !phone)
      return res.status(400).json({ error: "Email and phone are required" });
    if (!validateEmail(email))
      return res.status(400).json({ error: "Invalid email" });
    if (!validatePhone(phone))
      return res.status(400).json({ error: "Invalid phone number" });

    const duplicate = await db.findDuplicateSubscriber(req.admin.groupId, email, phone);
    if (duplicate)
      return res.status(409).json({ error: "Subscriber already exists" });

    const returnUrl = `${req.protocol}://${req.get("host")}/onboarding-complete.html`;
    const { accountId, url: onboardingUrl } = await payments.createSubscriberOnboardingLink(
      email, returnUrl
    );

    const sub = await db.addSubscriber(req.admin.groupId, email, phone, accountId, note || "");
    res.json({ success: true, subscriber: sub, onboardingUrl, mock: payments.MOCK });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/admin/subscribers/:id", authMiddleware, async (req, res) => {
  try {
    await db.removeSubscriber(req.admin.groupId, req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Admin: balance & transactions ─────────────────────────────────────────────

app.get("/api/admin/balance", authMiddleware, async (req, res) => {
  try {
    const { balance_cents } = await db.getBalance(req.admin.groupId);
    res.json({ balance_usd: (balance_cents / 100).toFixed(2), balance_cents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/transactions", authMiddleware, async (req, res) => {
  try {
    res.json(await db.getRecentTransactions(req.admin.groupId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/donations", authMiddleware, async (req, res) => {
  try {
    res.json(await db.getRecentDonations(req.admin.groupId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Catch-all ─────────────────────────────────────────────────────────────────

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ── Start ─────────────────────────────────────────────────────────────────────

async function main() {
  await db.initialize();
  startMonitor(parseInt(process.env.MONITOR_INTERVAL_MS) || 60_000);
  const port = parseInt(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`UBIO running on port ${port}`));
}

main().catch(console.error);
