# Price Radar — marketplace price tracker

**Live demo:** [price-tracker-psi-red.vercel.app](https://price-tracker-psi-red.vercel.app)

Paste a product URL and Price Radar scrapes the page (a universal parser: JSON-LD /
Open Graph / microdata / CSS-class heuristics — it works on most online stores
without being tied to a specific marketplace), re-checks the price every hour,
keeps the history in PostgreSQL and notifies you by email and/or browser push
(Web Push API) when the price drops below your threshold.

## Stack

- **Backend**: Node.js + TypeScript, Express, Playwright (scraping), Prisma + PostgreSQL, node-cron, Nodemailer, web-push.
- **Frontend**: React + Vite + TypeScript, Chart.js (price history chart), GSAP + Lenis (motion).

## Structure

```
price-tracker/
  server/     # API + scraper + cron
  client/     # React dashboard
  api/        # Vercel serverless entry
  docker-compose.yml   # Postgres for local development
```

## Getting started

### 1. Database

```bash
docker compose up -d
```

Or point `server/.env` at Neon or any PostgreSQL (`DATABASE_URL` and `DIRECT_DATABASE_URL`).

### 2. Backend

```bash
cd server
cp .env.example .env      # check DATABASE_URL, SMTP_*, VAPID_*
npm install
npx web-push generate-vapid-keys   # put the keys in .env if you need Web Push
npm run prisma:migrate -- --name init
npm run dev                # http://localhost:4000
```

Locally the backend starts its own cron (hourly by default, `SCRAPE_CRON` in `.env`).

### Production: hourly scheduler

Vercel Hobby has no hourly cron, so in production the check is triggered by a **GitHub Action**
(`.github/workflows/hourly-scrape.yml`) — a POST to `/api/scrape/run-now` once an hour.

Repository secrets (Settings → Secrets → Actions):

- `APP_URL` — `https://price-tracker-psi-red.vercel.app`
- `CRON_SECRET` — the same Bearer token as the Vercel env `CRON_SECRET`

Manual run: Actions → **Hourly price check** → **Run workflow**.

Alternative without GitHub: [cron-job.org](https://cron-job.org) — a POST every hour to
`https://price-tracker-psi-red.vercel.app/api/scrape/run-now` with the header
`Authorization: Bearer <CRON_SECRET>`.

See [docs/CRON-SETUP.md](docs/CRON-SETUP.md) for all options.

### 3. Frontend

```bash
cd client
cp .env.example .env       # VITE_API_URL can stay empty — Vite proxies /api
npm install
npm run dev                 # http://localhost:5173
```

### 4. Email notifications

Set SMTP in the backend `.env` (SendGrid works: `host=smtp.sendgrid.net`,
`user=apikey`, `pass=<API KEY>`). The email goes to the `notifyEmail` given when the
product was added.

### 5. Web Push

1. Generate keys: `npx web-push generate-vapid-keys` (in the `server` folder).
2. Put `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` into `server/.env`.
3. Open the dashboard and allow notifications in the browser — the subscription is
   saved in the database, and when the price drops the browser gets a push even if
   the tab is closed (service worker `client/public/sw.js`).

## Adding a product

On the dashboard: the "Product URL" field plus an optional "Price threshold" and email.
The service scrapes the page once right away to show the current price, without
waiting for the hourly cron.

## Universal parser

`server/src/scraper/extractor.ts` tries, in order:

1. `<script type="application/ld+json">` with a `Product`/`Offer` schema.
2. Open Graph / `product:price:*` meta tags.
3. `itemprop="price"` microdata.
4. A heuristic: the first text node with a class/id that looks like `price`.

It starts with a plain HTTP request (enough for stores with JSON-LD / Open Graph).
If the raw HTML has no price, Playwright starts and renders the page.

If the parser can't find a price on a marketplace with anti-bot protection (Ozon,
Wildberries, Amazon), the product's `lastError` shows the reason.
