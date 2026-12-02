# AGENTS.md — Repo memory

This is the reference for anyone, human or agent, working in this repo. Read it before you make changes.
**After any change, update the "Current state" sections if they no longer match, and add an entry to the Change log.**

## What this is

**PSMHA Ice Check** (`psmha-ice-check`) is a Next.js app. It checks whether two tables on the PSMHA (SportsEngine) site can be read, and shows their current listings:

| Key | Label | Ice type | Source | How it's located |
| --- | --- | --- | --- | --- |
| `iceforsale` | Ice For Sale | `practice` | https://www.psmha.ca/iceforsale | The only `table.dataTable` on the page |
| `swap120` | 120+ min Ice Swap Board | `game_swap` | https://www.psmha.ca/iceschedule | The `.pageElement.tableElement` whose `h3` matches `/^120\+?\s*min/i` (site heading is currently "120 MIN Game Slots") |

The app parses nothing else on either page. A table counts as **readable** when the page returns HTTP 200 and the table is found with its column headers. An empty table still counts as readable.

A Vercel Cron job (hourly) also saves the listings to the Neon Postgres table `ice_availability` (see **Database**) and emails any newly added listings (see **Notifications**).

## Stack

- Next.js 15 (App Router), React 19, TypeScript (strict)
- `cheerio` parses the HTML on the server
- `@neondatabase/serverless`: the Neon Postgres driver (HTTP)
- Deploys to Vercel. `vercel.json` only defines the cron job. `next.config` is not used.
- Path alias: `@/*` resolves to the repo root

## Layout

```
app/
  layout.tsx          Root layout and metadata
  page.tsx            "/" status page (server component, force-dynamic). Runs checkAll() and renders a card plus a table for each target
  globals.css         Styles (.card, .badge, .ok/.bad, .muted, .scroll)
  api/check/route.ts  GET /api/check returns JSON { ok, results }, with status 200, or 503 if any table isn't readable. Read-only, writes nothing
  api/cron/save-ice/route.ts  GET runs saveAll() then notifyNew(), and returns JSON { ok, results: SaveResult[], notify: NotifyResult, alert: AlertResult }, with status 200, or 503 on any read, DB or email error. Returns 401 if CRON_SECRET is set and the Bearer token doesn't match
lib/
  iceTables.ts        TARGETS (each one sets an iceType), fetching and parsing (checkTable, checkAll), types TableCheck, ParsedTable and IceType
  saveIce.ts          Maps parsed rows to ice_availability and upserts them (saveAll). Parsers: parseIceDate, parseDuration, addMinutes, toSlot
  notify.ts           notifyNew(): emails never-notified available slots via Resend, deduped by ice_availability.notified_at. alertFailures(): emails when a source is unreadable, max once per 24 h per source, state in alert_state
  db.ts               Neon client: exports `sql` tagged template. Throws on import if DATABASE_URL is missing
vercel.json           Cron: /api/cron/save-ice hourly, as 24 once-a-day entries (`0 H * * *`, paths `?t=0000`…`?t=2300`), because Hobby rejects schedules that run more than once a day. The query only makes each path unique; the route ignores it
```

## Key behaviour (lib/iceTables.ts)

- Fetches use `cache: "no-store"`, a 10 s timeout and a custom User-Agent (`PSMHA-ice-checker/1.0`).
- SportsEngine markup: `.pageElement.tableElement > h3 + .tableWrapper > table.dataTable`.
- Each row is returned as `Record<header, cellText>`, with whitespace collapsed.
- Error strings: `HTTP <status>`, `Table not found — page layout may have changed`, `Table found but no headers parsed`, or the error message from the fetch.
- Times are displayed in the `America/Regina` time zone.

## Database

- Client: `import { sql } from "@/lib/db"`, then ``await sql`SELECT ... WHERE id = ${id}` ``. Values in the template are passed as parameters.
- Env: `DATABASE_URL` is the Neon connection string. Locally it goes in `.env.local` (gitignored). On Vercel, set it as a project env var.
- Env: `CRON_SECRET` is optional but recommended on Vercel. When it's set, Vercel Cron sends it as `Authorization: Bearer …` and the save route rejects requests without it. When it isn't set, the route is open to anyone.
- The connection string must start with `postgresql://`. A malformed scheme fails with `Wrong URL scheme or missing user, host or database`.
- The schema is managed by hand in Neon. The repo has no migrations.

### Table `public.ice_availability`

| Column | Type | Source |
| --- | --- | --- |
| `id` | bigserial PK | |
| `source` | text NOT NULL | Target key: `iceforsale` or `swap120` |
| `ice_type` | text NOT NULL | Comes from the target's `iceType`: `practice` for Ice For Sale, `game_swap` for the 120+ min swap board. Allowed values are enforced by CHECK `ice_availability_ice_type_check` |
| `slot_key` | text NOT NULL | `ice_date\|start_time\|rink`, lowercased. `UNIQUE (source, slot_key)` |
| `ice_date` | date | `Date` column, e.g. "Saturday, October 10". The site gives no year, so the year closest to today (Regina time) is used |
| `start_time` | text | `Start Time`, as displayed, e.g. "4:30 PM" |
| `end_time` | text | Start plus duration, same format |
| `rink` | text | `Location` |
| `duration_minutes` | int | `Duration`, e.g. "135" |
| `details` | jsonb | The whole raw row (`Cost`, `Status`, `Posted`, and so on) |
| `first_seen_at` / `last_seen_at` | timestamptz | When the slot was first and last seen |
| `is_available` | bool | `false` once the slot drops off the site |
| `notified_at` | timestamptz, nullable | When the new-listing email for this slot was sent. `NULL` means not yet emailed. Rows that existed before notifications were added were backfilled to `first_seen_at` |

### Save semantics (`saveAll`)

- Each run uses one `seenAt` timestamp. Rows are upserted in one statement using `jsonb_to_recordset`, with `ON CONFLICT (source, slot_key)`, which refreshes the fields, sets `last_seen_at`, and sets `is_available = true`.
- Afterwards, rows from that source with `last_seen_at < seenAt` are set to `is_available = false`. Rows are never deleted.
- A source that isn't readable is skipped completely, so a failed fetch never marks listings unavailable. A readable, empty table does mark them all unavailable.
- Column headers are matched by regex (`/^date$/`, `/^start/`, `/^duration/`, `/^(location|rink|arena)/`), so small header changes still work.
- Current headers: Ice For Sale (as of 2026-12-01) has `Date, Day of Week, Start Time, Duration (min), Location Name, Total Cost, Notes`, with dates as `MM-DD-YYYY` (e.g. `12-04-2026`); it used to have `Date, Start Time, Duration, Location, Cost` with dates like "Saturday, October 10". `parseIceDate` accepts both. The email picks cost and status by header regex (`/cost/i`, `/^status/i`). The swap board (as of 2026-11-18) has `Date, Day of Week, Start Time, Location, Duration, Notes`; it used to have `Status, Posted`.

## Notifications (lib/notify.ts)

- After saving, `notifyNew()` sends **one** email listing every row with `notified_at IS NULL AND is_available`, grouped by source.
- Dedup: it claims rows first (`UPDATE … SET notified_at = now() … RETURNING`) and then sends. If the send fails, it sets the claimed rows back to `NULL`, and the next run retries them. A slot that drops off and later reappears keeps its `notified_at`, so it's never emailed twice. A slot is "new" when its `(source, slot_key)` is new, so a changed date, start time or rink counts as a new slot.
- It only ever notifies about additions. Removals and changes to `details` (cost, status) don't send anything.
- Sent via the Resend HTTP API with `fetch`, with no SDK dependency. Env: `RESEND_API_KEY` and `NOTIFY_EMAIL_TO` (comma-separated). Optional `NOTIFY_EMAIL_FROM`, default `PSMHA Ice <onboarding@resend.dev>`; that sender can only deliver to the Resend account owner's own address until you verify a domain. If either required var is missing, notifications are skipped (`notify.skipped`) and no rows are claimed.

### Failure alerts (`alertFailures`)

- If a source is unreadable (HTTP error, table not found, DB error), one email names it. Each source is limited to one email per 24 h. A source that reads fine again clears its state, so the next failure alerts at once. Needs the same `RESEND_API_KEY` and `NOTIFY_EMAIL_TO`.
- Table `public.alert_state` (`key text PK`, `last_sent_at timestamptz NOT NULL`), created by hand in Neon on 2026-11-18. `key` is the source key.

## Deployment

- GitHub `tgelsinger/iceschedule` is connected to a single Vercel project, `iceschedule`, under the `bigt2` team. A second project, `psmhaiceschedule`, was a duplicate and was deleted on 2026-10-11.
- Pushing a non-`main` branch creates a **Preview** deployment, and pushing to `main` creates **Production**. Vercel runs cron jobs **only on Production**, so the save cron job runs only once this code is on `main`.
- Every deployment URL, preview and production, is behind Vercel Authentication (SSO). Calls from outside, such as `curl`, get a 302 redirect to `vercel.com/sso-api`. Vercel's own cron calls aren't affected.
- Env vars needed in the project: `DATABASE_URL`, plus `CRON_SECRET`, which is recommended, and `RESEND_API_KEY` and `NOTIFY_EMAIL_TO` for emails. `lib/db.ts` throws on import if `DATABASE_URL` is missing, so a missing value makes the build fail during "Collecting page data".
- To confirm saves are running, check that `max(last_seen_at)` in `ice_availability` moves forward every hour (roughly; see the Hobby timing note under Conventions), or look at the cron logs in Vercel → Project → Settings → Cron Jobs.
- `npm warn deprecated whatwg-encoding@3.1.1` during install comes from `cheerio → encoding-sniffer → whatwg-encoding`. It's harmless and we can't act on it until cheerio updates.

### Deployment status (2026-10-12 12:48 UTC)

- Production (`iceschedule`) runs `0f74166`, with email notifications and the hourly cron (24 entries). (Superseded: `aea556e` and `2838199` (30-minute cron, swap heading fix, failure alerts) were committed on 2026-11-18 but **not pushed** until 2026-12-01, together with `d274ac7`. Production then ran `d274ac7` with 48 entries; on 2026-12-02 the cron went back to hourly, 24 entries `?t=0000`…`?t=2300`.) Deployed from a push to `main` on 2026-10-12. `RESEND_API_KEY` and `NOTIFY_EMAIL_TO` are set for Production.
- Verified end to end: a manual cron run at 12:47 UTC saved listings, and Resend accepted the new-listing email (`notified_at` was set).
- Gotcha: a dashboard **Redeploy** rebuilds the deployment you click, not the latest commit. On 2026-10-11 a redeploy left Production on `9855ebe` (old 12:00 UTC cron job, no email code). To check, Settings → Cron Jobs should list 24 entries, `?t=0000` to `?t=2300` (`?h=00`…`?h=23` means the 2026-10 hourly build; 48 entries up to `?t=2330` means the 30-minute build). Redeploys started from the dashboard don't show up in GitHub's deployments list.

## Commands

```sh
npm install
npm run dev     # local dev
npm run build   # production build
npm start
```

There are no tests and no lint config yet. To run a save locally, start `npm run dev` and then `curl localhost:3000/api/cron/save-ice`. If `CRON_SECRET` is set in `.env.local`, add `-H "Authorization: Bearer $CRON_SECRET"`.

## Conventions

- Keep the scraping narrow: read only the two target tables.
- Write server components and route handlers with `export const dynamic = "force-dynamic"` so the data is always live.
- Code style is small, dense TypeScript, with comments only where the reason isn't obvious.
- Only the cron route writes to the database. Pages and `/api/check` stay read-only.
- Vercel Hobby only allows each cron entry to run once a day (100 entries per project), so separate run times are separate entries. That's how the hourly schedule works. Hobby may also fire the job at any point within the scheduled hour (for example 05:00–05:59), so runs aren't evenly spaced. If you need exact times or a higher frequency, use Pro or an external scheduler that calls the route with the secret.
- Cron schedules are in UTC. Saskatchewan (`America/Regina`) is UTC−6 all year, with no daylight saving, so the conversion never changes.

## Change log

Newest first. Use the format `YYYY-MM-DD: summary (files)`.

- **2026-12-02**: Cron back to hourly (24 entries, `?t=0000`…`?t=2300`) to halve requests to psmha.ca. Since about 2026-12-01 both pages return HTTP 403 from a Cloudflare bot check (`cf-mitigated: challenge`), even with a browser User-Agent and from a home IP; `alertFailures` emailed about it. Not bypassing it; waiting, or asking PSMHA to allow the checker. (`vercel.json`, `AGENTS.md`)
- **2026-12-01**: Fixed "?" dates in Ice For Sale emails. Around 2026-11-17 the site switched the Date column to `MM-DD-YYYY` (`12-04-2026`), which `parseIceDate` didn't match (it only accepted `/`), so `ice_date` was NULL and the raw date went into `slot_key`. It now accepts `-` too. The site also renamed Cost to "Total Cost", so the email now finds cost by regex. Rows saved with NULL `ice_date` have slot keys like `12-04-2026|…`; after the deploy, all 14 were backfilled (ice_date set, keys rewritten to `2026-12-04|…`); no duplicates. Pushed `d274ac7` to `main` on 2026-12-01, which also shipped the unpushed 2026-11-18 commits; Vercel Production succeeded. (`lib/saveIce.ts`, `lib/notify.ts`, `AGENTS.md`)
- **2026-11-18**: Fixed the swap board going silent. PSMHA renamed the heading from "120+ min…" to "120 MIN Game Slots", so the regex missed it and `swap120` was skipped from 2026-11-09 (not a Vercel quota problem). Regex is now `/^120\+?\s*min/i`. Added `alertFailures()` (emails when a source is unreadable, max 1/24 h per source) and the `alert_state` table. Tested locally with email off: 15 swap slots saved. Pushed together with the 30-minute cron. (`lib/iceTables.ts`, `lib/notify.ts`, `app/api/cron/save-ice/route.ts`, `AGENTS.md`)

- **2026-10-16**: Cron now runs every 30 minutes as 48 once-a-day entries (`:00` and `:30` each hour, paths `?t=HHMM`), replacing the 24 hourly entries. Hobby timing means the spacing is approximate. (`vercel.json`, `AGENTS.md`)
- **2026-10-12**: Cron now runs hourly as 24 once-a-day entries, replacing the 05:00/20:00 SK pair. Each run can send at most one new-listing email, so overnight emails are possible. (`vercel.json`, `AGENTS.md`)
- **2026-10-12**: Verified email notifications in Production. Production had been on `9855ebe` after a dashboard redeploy of the wrong deployment. After `87c3d58` was redeployed, a manual cron run saved listings and sent the email. Updated the Deployment status. (`AGENTS.md`)
- **2026-10-11**: Added email notifications for new listings. Added `lib/notify.ts`, which the cron route calls after `saveAll()`. In Neon, added `ice_availability.notified_at` (timestamptz, nullable) and backfilled the 3 existing rows to `first_seen_at`. Tested locally: with no new rows nothing is sent, and when the send fails (fake key, Resend 401) the claim is released. A real email was sent through Resend (test sender `onboarding@resend.dev`), and a second run right after sent nothing. (`lib/notify.ts`, `app/api/cron/save-ice/route.ts`, `AGENTS.md`)
- **2026-10-11**: Changed the cron schedule from once a day at 12:00 UTC to twice a day, at 05:00 and 20:00 Saskatchewan time (`0 11 * * *` and `0 2 * * *` UTC). (`vercel.json`, `AGENTS.md`)
- **2026-10-11**: Merged `add-neon-db` into `main` (fast-forward to `9855ebe`). The `iceschedule` Production deployment succeeded. (`AGENTS.md`)
- **2026-10-11**: Deleted the duplicate Vercel project `psmhaiceschedule`. Only `iceschedule` remains. (`AGENTS.md`)
- **2026-10-11**: Checked the deployment after the user redeployed. Production on both Vercel projects is still `4760d84` and has no save route. The `3aca5a6` preview built on `iceschedule` and failed on `psmhaiceschedule`. Previews are behind SSO and don't run crons, so nothing has saved from Vercel yet. Added the Deployment section and documented the `whatwg-encoding` warning. (`AGENTS.md`)
- **2026-10-11**: Added the `ice_type` column to `ice_availability` (text NOT NULL, CHECK in (`practice`, `game_swap`)), ran in Neon as a transaction. The 3 existing `iceforsale` rows were backfilled to `practice`. `TARGETS` now has `iceType` and the upsert writes it. To add a new ice type, update the CHECK constraint and the `IceType` union together. (`lib/iceTables.ts`, `lib/saveIce.ts`, `AGENTS.md`)
- **2026-10-11**: Listings are now saved to Neon `ice_availability`. Added `lib/saveIce.ts`, which upserts by `(source, slot_key)` and marks missing slots unavailable, plus the cron route `app/api/cron/save-ice/route.ts` and a daily cron in `vercel.json`. The table was created by hand in Neon before this change. Tested against live data: 3 Ice For Sale rows saved, re-runs don't create duplicates, and a stale row was marked unavailable. Also fixed a `ppostgresql://` typo in the local `.env.local` `DATABASE_URL`. (`lib/saveIce.ts`, `app/api/cron/save-ice/route.ts`, `vercel.json`, `AGENTS.md`)
- **2026-10-11**: Added this AGENTS.md as the repo memory.
- **2026-10-11**: Added the Neon database helper `lib/db.ts`, which exports `sql` from `neon(DATABASE_URL)`. Added `.env*.local` to `.gitignore`.
- **2026-10-11**: Installed `@neondatabase/serverless` ^1.2.0 (`package.json`, `package-lock.json`). `npm install` reported audit warnings, which are not yet addressed.
- **2026-10-11**: Initial commit (`4760d84`): the Next.js app, the status page, `/api/check`, and the cheerio table parser in `lib/iceTables.ts`.
- **2026-10-11**: Repo initialized (`ae3f40d`).
