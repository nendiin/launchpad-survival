# Launchpad Survival

**What share of Solana tokens still have real liquidity after launch — per launchpad / venue?**

A static dashboard for the **Long Tail Hackathon (CoinGecko API × Superteam)**, track **Analytics, Data & Media**. It measures true Solana launch cohorts with the CoinGecko Onchain megafilter — pools created in a fixed 24-hour window 7 and 30 days ago — and shows the share still trading, split by venue: Pump.fun, Raydium, Meteora, Orca, and Other. "Still trading" means 24h volume ≥ $100 and (reserve or FDV ≥ $1,000); reserve alone is misleading for Pump.fun bonding-curve pools.

Built 10–15 Dec 2026 during the hackathon. No backend, no build step, no external dependencies — plain HTML/CSS/JS that runs from any static host or a local server.

## Screenshots

![Dashboard — desktop](screenshots/dashboard-desktop.png)
*Desktop view: KPI cards, survival chart, venue table, top pools, live section.*

![Dashboard — mobile](screenshots/dashboard-mobile.png)
*Mobile view (390px): stacked KPIs, scrollable chart and tables.*

Screenshots taken 10 Dec 2026 from the live snapshot (`data/snapshot.json`, megafilter mode).

## Setup & run

Requires only a static file server (Python 3 or Node). No install step.

```bash
# option 1 — Python (tested)
python3 -m http.server 8123

# option 2 — Node (npx serve)
npx serve .
```

Then open <http://localhost:8123/> in a browser.

> The dashboard reads `data/snapshot.json` if present, otherwise it falls back to
> `data/snapshot.fixture.json` (clearly labelled example numbers) so the page
> always renders. Open the page directly from disk (`file://`) also works for the
> snapshot, but the live CoinGecko section needs `http(s)://` because of CORS.

## Regenerate the snapshot

The snapshot is produced by `scripts/fetch-cohorts.mjs` from the CoinGecko Onchain API:

```bash
# Sample mode — public endpoints, no API key needed
node scripts/fetch-cohorts.mjs

# Full-cohort mode — CoinGecko Analyst key, via the custom.coingecko helper
node scripts/fetch-cohorts.mjs --mode megafilter
```

Full-cohort mode calls the CoinGecko **Pro API through the helper**
`~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py`
(`python3 coingecko.py /api/v3/onchain/pools/megafilter networks=solana ...`).
The Analyst key lives in the **Secure Vault** and is swapped in by the helper
only for the approved request to `pro-api.coingecko.com` — **the key is never
written to any file: no `.env`, no `COINGECKO_API_KEY`, no key in code,
arguments, or logs.** There is no `.env` file in this project; do not create
one with a real key.

Sample mode covers actively listed, volume-ranked pools. Full-cohort mode (`--mode megafilter`) uses CoinGecko's megafilter with `sort=pool_created_at_desc` plus a binary search over pages to measure complete 7-day and 30-day launch cohorts (pools created 3–4 Dec and 10–11 Nov 2026), including pools that already died. It writes a new `data/snapshot.json` with `"mode": "megafilter"` and a `"cohorts"` object (`7d` / `30d` with sampled/survived/rate per venue) and the dashboard picks it up automatically — no code change needed.

## How CoinGecko API is used

CoinGecko data is the core of this project — every number on the page comes from it:

| Use | Endpoint | Key needed |
|---|---|---|
| Snapshot: pool list, reserve, volume, creation time, DEX/venue | `GET /onchain/networks/solana/pools` | No (sample mode) |
| Full cohorts: pools by creation-time window | megafilter | Yes (Analyst) |
| Full cohorts: price history per pool | pool OHLCV | Yes (Analyst) |
| Live section: newest pools | `GET /onchain/networks/solana/new_pools` | No |
| Live section: trending pools | `GET /onchain/networks/solana/trending_pools` | No |

The live section is fetched from the browser, cached in `localStorage` for 5 minutes, and fails gracefully: if the public endpoints return an error (they are flaky without a key), the page shows *"live data unavailable — showing snapshot from <time>"* and never fakes live data. Attribution ("Data from CoinGecko API", linked to coingecko.com) appears in every section that displays data.

## How Solana is used

All data is Solana onchain data: the dashboard queries CoinGecko's onchain index for `network=solana` only. Pools are Solana DEX/launchpad pools (Pump.fun, Raydium, Meteora, Orca), pool age is measured from onchain pool creation time, and retention is defined on onchain trading activity (24h volume) plus reserve/FDV in USD. No other chain is included.

## Methodology & limitations

- **Retention definition:** a pool counts as "retained" when it is still trading — 24h volume ≥ $100 **and** (reserve ≥ $1,000 **or** FDV ≥ $1,000) at snapshot time. Reserve alone misleads: Pump.fun bonding-curve pools can show reserve ≈ $0 while holding millions in FDV, and dead pools keep stale reserve/FDV long after volume hits $0 — volume is the deciding signal.
- **Full cohorts (this snapshot):** true 7-day and 30-day launch cohorts from megafilter (`sort=pool_created_at_desc`, windows located by binary search + widening pass, duplicates removed). The megafilter list is not strictly sorted, and the two windows are **not directly comparable**: the 30-day window yielded only ~272 indexed pools vs ~26,800 in the 7-day window — either launches exploded ~50× in a month or the index prunes dead pools — so the 30-day rate (19.9%) is likely an upper bound; the 7-day rate (0.6%) is the most trustworthy number.
- **Sample mode (fallback):** `node scripts/fetch-cohorts.mjs` without `--mode megafilter` covers actively listed, volume-ranked pools instead — not every token that ever launched. Pools that died and disappeared from listings are under-represented, so **survivorship bias** pushes those rates upward; treat them as an upper bound on true survival.
- **Venue mapping:** pools are grouped by DEX/launchpad as reported by CoinGecko.
- **Full cohorts:** true 7-day and 30-day launch cohorts are live in this snapshot (megafilter + OHLCV) — see "Full-cohort mode" on the dashboard.

## Project structure

```text
index.html                  dashboard markup (all sections)
styles.css                  dark theme, mobile-friendly, no frameworks
app.js                      snapshot loading, hand-built SVG chart, live fetch + cache
data/snapshot.json          real snapshot (generated by scripts/fetch-cohorts.mjs)
data/snapshot.fixture.json  labelled example data, used when snapshot.json is absent
scripts/fetch-cohorts.mjs   snapshot generator (sample / megafilter modes)
screenshots/                 dashboard screenshots for the listing
```

## Attribution

Data from [CoinGecko API](https://www.coingecko.com/). Built for the [Long Tail Hackathon](https://superteam.fun/earn/listing/long-tail-analytics-data-and-media-with-coingecko-data/) (CoinGecko API × Superteam), track Analytics, Data & Media.
