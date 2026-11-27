# Hourly price checks (production)

Vercel Hobby has no hourly cron. There are three working options.

## Option A — GitHub Actions (recommended, active)

The workflow [`.github/workflows/hourly-scrape.yml`](../.github/workflows/hourly-scrape.yml)
is in the repo, and the repository secrets (`APP_URL`, `CRON_SECRET`) are set.
Once an hour it sends a POST to `/api/scrape/run-now`.

Check: **Actions** → **Hourly price check** → **Run workflow**.

A copy of the workflow is kept in [`scripts/hourly-scrape.workflow.yml`](../scripts/hourly-scrape.workflow.yml).
Pushing changes to workflow files needs a token with the `workflow` scope:

```bash
gh auth refresh -h github.com -s workflow
git push origin master
```

---

## Option B — cron-job.org

1. Sign up: https://console.cron-job.org/signup
2. **Cronjobs** → **Create cronjob**
3. **URL:** `https://price-tracker-psi-red.vercel.app/api/scrape/run-now`
4. **Schedule:** Every hour (`0 * * * *`)
5. **Request method:** POST
6. **Headers** (Add header):
   - Name: `Authorization`
   - Value: `Bearer <CRON_SECRET>` — the value from the Vercel env `CRON_SECRET`
7. Save → **Enable**

Check: the **Run now** button in cron-job.org, then `lastCheckedAt` updates for the products on the dashboard.

---

## Option C — Windows Task Scheduler

A Windows machine can register the task **`PriceTrackerHourlyScrape`**, which pings
production once an hour while the computer is on.

```powershell
# Check status
schtasks /Query /TN PriceTrackerHourlyScrape /FO LIST

# Manual run
powershell -File scripts/trigger-scrape.ps1

# Install / reinstall
powershell -File scripts/install-hourly-task.ps1
```

The secret is stored locally in `scripts/.cron-secret.local` (not committed to git).

For 24/7 checks that don't depend on a PC, use GitHub Actions or cron-job.org (options A/B).

---

## Manual ping (debugging)

```bash
curl -X POST \
  -H "Authorization: Bearer <CRON_SECRET>" \
  https://price-tracker-psi-red.vercel.app/api/scrape/run-now
```

Response: `{"checked":N,"alerts":M,"errors":K}`
