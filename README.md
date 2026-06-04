# UBIO — Open UBI Platform

A federated USD UBI platform. Anyone can create a group and manage who receives payouts. Donations come in via card (Stripe); payouts go out to subscribers' bank accounts or cards (Stripe Connect).

## How it works

1. **Anyone creates a group** — they get an admin dashboard
2. **Donors give via card** — processed through Stripe
3. **Admins add subscribers** — the institution validates who's eligible
4. **Subscribers link their bank/card** — via Stripe Connect onboarding
5. **The platform distributes payouts** — automatically, round-robin, when funds accumulate

## Setup

### Prerequisites
- Node.js 18+
- PostgreSQL
- Stripe account (for production; mock mode works without one)

### 1. Install

```bash
npm install
```

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env`:

```env
DATABASE_URL=postgresql://user:password@localhost:5432/ubio
JWT_SECRET=          # generate with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
PORT=3000
MONITOR_INTERVAL_MS=60000
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_MOCK=true     # set false in production
```

### 3. Create database

```bash
createdb ubio
```

Schema is created automatically on first run.

### 4. Run

```bash
node server.js
```

## Mock mode

With `STRIPE_MOCK=true`:
- Donations are confirmed immediately (no real charge)
- Payouts are logged to console (no real transfer)
- Subscriber onboarding returns a placeholder URL

Set `STRIPE_MOCK=false` and provide real Stripe keys to go live.

## Going live with Stripe

1. Create a [Stripe account](https://stripe.com) and enable Connect
2. Get your secret key and webhook secret from the Stripe dashboard
3. Set up a webhook endpoint pointing to `https://yourdomain.com/api/webhook` for the `payment_intent.succeeded` event
4. Set `STRIPE_MOCK=false` in `.env`

## Pages

| URL | Description |
|-----|-------------|
| `/` | Public group directory, subscribe, donate |
| `/admin.html` | Admin dashboard |
| `/admin.html?slug=your-group` | Direct login link |

## API

### Public
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/groups` | List groups |
| GET | `/api/groups/:slug` | Group info |
| POST | `/api/groups` | Create group |
| POST | `/api/groups/:slug/subscribe` | Subscribe |
| POST | `/api/groups/:slug/donate` | Donate |
| POST | `/api/groups/:slug/login` | Admin login |

### Admin (JWT)
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/admin/subscribers` | List subscribers |
| POST | `/api/admin/subscribers` | Add subscriber |
| DELETE | `/api/admin/subscribers/:id` | Remove subscriber |
| GET | `/api/admin/balance` | Pool balance |
| GET | `/api/admin/transactions` | Payout history |
| GET | `/api/admin/donations` | Donation history |

## Payout logic

Every `MONITOR_INTERVAL_MS` (default 60s), the monitor checks each group.

- Payout unit: `$1.00 × round_threshold` per subscriber per round
- Rounds available: `floor(balance / payout_unit)`
- Recipients per cycle: `floor(rounds / 2)` — conservative, prevents over-paying
- Subscribers without a linked Stripe account are skipped until they complete onboarding

## File structure

```
ubio/
├── server.js       # Express app + routes
├── db.js           # Postgres schema + queries
├── payments.js     # Stripe abstraction (mock-safe)
├── monitor.js      # Payout loop
├── .env.example    # Config template
└── public/
    ├── index.html  # Public page
    └── admin.html  # Admin dashboard
```
