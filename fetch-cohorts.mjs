#!/usr/bin/env node
/**
 * Launchpad Survival — CoinGecko onchain data pipeline
 * Track: Analytics, Data & Media (Long Tail Hackathon, CoinGecko API x Superteam)
 *
 * ZERO dependency, Node 18+ (uses global fetch).
 *
 * MODE sample (default, NO key needed — CoinGecko public demo API):
 *   Paginates GET /onchain/networks/solana/pools (volume-ranked, 20/page),
 *   buckets each pool by age from pool_created_at, computes retention per
 *   age bucket and per venue. Writes data/snapshot.json.
 *
 *   node scripts/fetch-cohorts.mjs
 *   node scripts/fetch-cohorts.mjs --mode sample --pages 25
 *
 * MODE megafilter (CoinGecko Analyst key via the custom.coingecko helper):
 *   Uses GET /api/v3/onchain/pools/megafilter with networks=solana and
 *   sort=pool_created_at_desc, paginated. pool_age_min/max are IGNORED by
 *   the API (verified live 10 Dec 2026), and the network-scoped path
 *   /onchain/networks/solana/pools/megafilter 404s — so cohorts are found
 *   by BINARY SEARCH over pages: find the page range whose pool_created_at
 *   falls in the cohort window, then sample ~500 pools evenly across it.
 *   Windows: 7d = created 2026-12-03..2026-12-04, 30d = created
 *   2026-11-10..2026-11-11. Writes data/snapshot.json with mode
 *   "megafilter" plus a "cohorts" object ({7d, 30d}).
 *
 *   node scripts/fetch-cohorts.mjs --mode megafilter
 *
 *   The Analyst key lives in the Secure Vault and is NEVER in this repo:
 *   every Pro call goes through
 *   ~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py, which
 *   swaps a surrogate for the real key only on the approved request to
 *   pro-api.coingecko.com. No .env, no COINGECKO_API_KEY, no key in any
 *   file, argument, or log. The script calls the helper via child_process
 *   execFile and caches raw JSON per page in hidden_files/cache/.
 *
 * PIPELINE RULES (the PUBLIC demo API is FLAKY from this VM — 401/0-result
 * responses appear at random, likely a shared-egress-IP demo quota):
 *   - sample mode: min 1.5 s between calls
 *   - megafilter mode (Pro API, 500 RPM): min 0.5 s between helper calls
 *   - max 3 retries with exponential backoff on 401 / 429 / 5xx
 *   - every fetched page is cached to hidden_files/cache/ ; cached pages are
 *     reused, never re-fetched (resume-friendly)
 *   - NEVER fabricate numbers: if only N pools come back, the snapshot
 *     reports exactly N, honestly
 *
 * Definitions (REVISED 10 Dec 2026, twice — see hidden_files/verification.md):
 *   Retained = volume_usd.h24 >= 100 AND (reserve_in_usd >= 1000 OR fdv_usd >= 1000)
 *   (1) reserve_in_usd alone MISJUDGED pump.fun pools: raw data shows
 *   pumpswap pools with reserve_in_usd ~$0 (e.g. "0.1186") while fdv_usd
 *   is $5.9M and h24 volume $50.9M — reserve does not reflect
 *   bonding-curve / migrated pump liquidity. Hence the fdv leg.
 *   (2) fdv_usd alone is also gameable: Pro data shows a pool with
 *   fdv_usd $6.5 BILLION and h24 volume $0.10 ("fatcat / SOL", page 20000).
 *   Hence the volume floor: >= $100/day of real trading. A pool with a
 *   few dollars of volume and a $400 fdv still fails; a pool with $0.10
 *   volume and an absurd fdv fails too.
 *   Venue    = mapped from the pool's dex id (see venueOf(); mapping is
 *              enumerated from live data, unknown dex ids -> "other")
 */

import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const CACHE_DIR = join(ROOT, "hidden_files", "cache");
const OUT_PATH = join(ROOT, "data", "snapshot.json");

const BASE = "https://api.coingecko.com/api/v3/onchain";
const NETWORK = "solana";
const PAGE_SIZE = 20;
const MIN_DELAY_MS = 1500; // sample mode (flaky public demo API)
const MEGA_DELAY_MS = 500; // megafilter mode (Pro API, 500 RPM)
const MAX_RETRIES = 3;
const MIN_RESERVE_USD = 1000;
const MIN_FDV_USD = 1000; // second substance leg of "retained" (see header)
const MIN_VOLUME_USD = 100; // volume floor of "retained" (see header, fatcat case)
const DEFAULT_PAGES = 25;
const TARGET_COHORT_POOLS = 500; // target sampled pools per cohort window
const OHLCV_CHECK_POOLS = 5; // top survivors cross-checked via OHLCV
const MAX_MEGA_PAGE = 500_000; // safety bound for binary search
const HELPER = join(
  process.env.HOME || "~",
  "workspace/custom-connectors/custom.coingecko/bin/coingecko.py"
);
const MEGA_PATH = "/api/v3/onchain/pools/megafilter";

const BUCKETS = [
  { id: "0-1d", label: "0–1 hari", maxDays: 1 },
  { id: "1-7d", label: "1–7 hari", maxDays: 7 },
  { id: "7-30d", label: "7–30 hari", maxDays: 30 },
  { id: "30d+", label: "30+ hari", maxDays: Infinity },
];
const VENUES = ["pump", "raydium", "meteora", "orca", "other"];

// ---------------------------------------------------------------- args
function parseArgs(argv) {
  const args = { mode: "sample", pages: DEFAULT_PAGES, out: OUT_PATH };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") args.mode = argv[++i];
    else if (a === "--pages") args.pages = parseInt(argv[++i], 10);
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--target") args.target = parseInt(argv[++i], 10);
    else if (a === "--help" || a === "-h") {
      console.log(`Usage:
  node scripts/fetch-cohorts.mjs [--mode sample|megafilter] [--pages N] [--out path]
  node scripts/fetch-cohorts.mjs --mode megafilter [--target N]
  Megafilter mode calls the custom.coingecko helper (key in Secure Vault, never in a file).`);
      process.exit(0);
    }
  }
  if (!["sample", "megafilter"].includes(args.mode)) {
    console.error(`Unknown --mode "${args.mode}" (sample|megafilter)`);
    process.exit(2);
  }
  return args;
}

// ------------------------------------------------------------ utilities
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
};
const rate = (retained, total) => (total > 0 ? retained / total : 0);

function venueOf(dexId) {
  // Mapping enumerated from live data (10 Dec 2026, see
  // hidden_files/endpoint-matrix.md). Unknown dex ids -> "other".
  // Seen live: pumpswap, pump-fun, raydium, raydium-launchlab, meteora,
  // meteora-dlmm, meteora-damm-v2, meteora-dbc, orca, pancakeswap-v3-solana,
  // stonkfun.
  if (!dexId) return "other";
  const d = String(dexId).toLowerCase();
  if (d.includes("pump")) return "pump"; // "pump-fun", "pumpswap"
  if (d.includes("raydium")) return "raydium"; // "raydium", "raydium-launchlab"
  if (d.startsWith("meteora")) return "meteora"; // "meteora", "meteora-dlmm", "meteora-damm-v2", "meteora-dbc"
  if (d.includes("orca")) return "orca";
  return "other";
}

function isRetained(p) {
  // Revised 10 Dec 2026 (see header + hidden_files/verification.md):
  // volume floor $100/day proves real recent trading; reserve OR fdv
  // >= $1000 proves economic substance. The fdv leg rescues pump.fun
  // pools whose reserve_in_usd is ~$0 despite huge volume; the volume
  // floor blocks absurd-fdv dead pools (fdv $6.5B, volume $0.10).
  return (
    p.volume_24h_usd >= MIN_VOLUME_USD &&
    (p.reserve_usd >= MIN_RESERVE_USD || p.fdv_usd >= MIN_FDV_USD)
  );
}

// Previous revision (vol > 0 instead of vol >= 100), kept only to count
// how many pools flip between definitions in the run summary.
function isRetainedV1(p) {
  return (
    p.volume_24h_usd > 0 &&
    (p.reserve_usd >= MIN_RESERVE_USD || p.fdv_usd >= MIN_FDV_USD)
  );
}

function bucketIdFor(createdAt, nowMs) {
  if (!createdAt) return null;
  const ageDays = (nowMs - Date.parse(createdAt)) / 86_400_000;
  if (!Number.isFinite(ageDays) || ageDays < 0) return null;
  for (const b of BUCKETS) if (ageDays < b.maxDays) return b.id;
  return "30d+";
}

// ------------------------------------------------------- HTTP + caching
let lastCallAt = 0;

async function fetchJson(url, headers, label) {
  // Retry max 3x with exponential backoff on 401 / 429 / 5xx.
  // 401s are retried deliberately: the public demo API flakes with
  // transient 401s from this VM (shared egress IP quota).
  let attempt = 0;
  for (;;) {
    const wait = MIN_DELAY_MS - (Date.now() - lastCallAt);
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    let res;
    try {
      res = await fetch(url, { headers });
    } catch (err) {
      attempt++;
      if (attempt > MAX_RETRIES) throw new Error(`${label}: network error after ${MAX_RETRIES} retries: ${err.message}`);
      console.warn(`  [${label}] network error (${err.message}), retry ${attempt}/${MAX_RETRIES} in ${2 ** attempt}s`);
      await sleep(2 ** attempt * 1000);
      continue;
    }
    if (res.ok) return await res.json();
    const retryable = res.status === 401 || res.status === 429 || res.status >= 500;
    attempt++;
    if (!retryable || attempt > MAX_RETRIES) {
      const body = await res.text().catch(() => "");
      throw new Error(`${label}: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    console.warn(`  [${label}] HTTP ${res.status}, retry ${attempt}/${MAX_RETRIES} in ${2 ** attempt}s`);
    await sleep(2 ** attempt * 1000);
  }
}

function cachePath(name) {
  return join(CACHE_DIR, name);
}

function readCache(name) {
  const p = cachePath(name);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    console.warn(`  cache ${name} corrupt, refetching`);
    return null;
  }
}

function writeCache(name, json) {
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(cachePath(name), JSON.stringify(json));
}

async function fetchPageCached(name, url, headers) {
  const cached = readCache(name);
  if (cached) {
    console.log(`  ${name}: from cache (${(cached.data || []).length} pools)`);
    return cached;
  }
  const json = await fetchJson(url, headers, name);
  writeCache(name, json);
  console.log(`  ${name}: fetched live (${(json.data || []).length} pools)`);
  return json;
}

// ------------------------------------------------------------ normalize
function normalizePool(p) {
  const a = p.attributes || {};
  const dexId = p.relationships?.dex?.data?.id ?? null;
  return {
    name: a.name ?? null,
    address: a.address ?? null,
    dex_id: dexId,
    venue: venueOf(dexId),
    created_at: a.pool_created_at ?? null,
    reserve_usd: num(a.reserve_in_usd),
    volume_24h_usd: num(a.volume_usd?.h24),
    fdv_usd: num(a.fdv_usd),
  };
}

function emptyVenueAgg() {
  const agg = {};
  for (const v of VENUES) agg[v] = { pools: 0, retained: 0, rate: 0 };
  return agg;
}

function aggregate(pools, nowMs) {
  const buckets = BUCKETS.map((b) => ({
    id: b.id,
    label: b.label,
    pools: 0,
    retained: 0,
    rate: 0,
    by_venue: emptyVenueAgg(),
  }));
  const byId = Object.fromEntries(buckets.map((b) => [b.id, b]));
  let withoutCreatedAt = 0;
  for (const p of pools) {
    const bid = bucketIdFor(p.created_at, nowMs);
    if (!bid) {
      withoutCreatedAt++;
      continue;
    }
    const b = byId[bid];
    const r = isRetained(p);
    b.pools++;
    if (r) b.retained++;
    const v = b.by_venue[p.venue];
    v.pools++;
    if (r) v.retained++;
  }
  for (const b of buckets) {
    b.rate = rate(b.retained, b.pools);
    for (const v of VENUES) b.by_venue[v].rate = rate(b.by_venue[v].retained, b.by_venue[v].pools);
  }
  const retainedTotal = pools.filter(isRetained).length;
  return { buckets, withoutCreatedAt, retainedTotal };
}

function topPools(pools, n = 10) {
  return [...pools]
    .sort((a, b) => b.volume_24h_usd - a.volume_24h_usd)
    .slice(0, n)
    .map((p) => ({
      name: p.name,
      address: p.address,
      venue: p.venue,
      created_at: p.created_at,
      reserve_usd: p.reserve_usd,
      volume_24h_usd: p.volume_24h_usd,
      fdv_usd: p.fdv_usd,
    }));
}

function atomicWrite(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

// ---------------------------------------------------------- mode: sample
async function runSample(args) {
  console.log(`mode=sample — paginating ${BASE}/networks/${NETWORK}/pools (target ${args.pages} pages x ${PAGE_SIZE})`);
  const headers = { Accept: "application/json" };
  const pools = [];
  const dexIds = new Set();
  let pagesFetched = 0;
  let stoppedReason = null;

  for (let page = 1; page <= args.pages; page++) {
    const name = `pools-page-${String(page).padStart(2, "0")}.json`;
    const url = `${BASE}/networks/${NETWORK}/pools?page=${page}`;
    let json;
    try {
      json = await fetchPageCached(name, url, headers);
    } catch (err) {
      console.error(`  page ${page} FAILED after retries: ${err.message}`);
      stoppedReason = `stopped at page ${page}: ${err.message}`;
      break;
    }
    const data = json.data || [];
    if (data.length === 0) {
      console.log(`  page ${page}: empty — end of list`);
      stoppedReason = `page ${page} returned 0 pools (end of list)`;
      break;
    }
    pagesFetched = page;
    for (const raw of data) {
      const p = normalizePool(raw);
      if (p.dex_id) dexIds.add(p.dex_id);
      pools.push(p);
    }
    if (data.length < PAGE_SIZE) {
      console.log(`  page ${page}: only ${data.length} pools — end of list`);
      stoppedReason = `page ${page} returned ${data.length} pools (< ${PAGE_SIZE}, end of list)`;
      break;
    }
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // SUPPLEMENT: if /pools pagination stalled early (the public demo API
  // 401s intermittently), top the sample up from the two endpoints that
  // still answer without a key — trending_pools and new_pools (page 1).
  // Deduplicated by pool address. This skews the sample young (new_pools
  // are brand-new launches, trending pools are hot right now) — the
  // methodology string says so explicitly. It is a stopgap until the
  // Analyst key unlocks megafilter; never a substitute for real cohorts.
  const seenAddresses = new Set(pools.map((p) => p.address).filter(Boolean));
  const supplementSources = [];
  if (pools.length < 100) {
    const extra = [
      { name: "trending_pools.json", url: `${BASE}/networks/${NETWORK}/trending_pools` },
      { name: "new_pools-page-01.json", url: `${BASE}/networks/${NETWORK}/new_pools?page=1` },
    ];
    for (const src of extra) {
      try {
        const json = await fetchPageCached(src.name, src.url, headers);
        let added = 0;
        for (const raw of json.data || []) {
          const p = normalizePool(raw);
          if (!p.address || seenAddresses.has(p.address)) continue;
          seenAddresses.add(p.address);
          if (p.dex_id) dexIds.add(p.dex_id);
          pools.push(p);
          added++;
        }
        if (added > 0) supplementSources.push(`${src.name.replace(".json", "")} (+${added})`);
        console.log(`  supplement ${src.name}: +${added} new pools`);
      } catch (err) {
        console.warn(`  supplement ${src.name} failed: ${err.message} — continuing without it`);
      }
    }
  }

  const { buckets, withoutCreatedAt, retainedTotal } = aggregate(pools, nowMs);

  const methodologyBase =
    `Sample of ${pools.length} pools from CoinGecko onchain /networks/solana/pools (volume-ranked, pages 1..${pagesFetched}). ` +
    `Each pool bucketed by age from pool_created_at. ` +
    `Retained = h24 volume_usd >= 100 AND (reserve_in_usd >= 1000 OR fdv_usd >= 1000). ` +
    `The fdv leg exists because reserve_in_usd does not reflect pump.fun bonding-curve / migrated-pool liquidity: raw API data shows pumpswap pools with reserve_in_usd ~$0 (e.g. $0.12) while fdv_usd is $5.9M and h24 volume $50.9M; the $100 volume floor exists because fdv_usd can be absurd (Pro data: fdv $6.5B with h24 volume $0.10). ` +
    `This is a sample of active pools, NOT every token launched; full-cohort mode via megafilter needs the Analyst key.`;
  const methodology =
    methodologyBase +
    (supplementSources.length > 0
      ? ` /pools pagination stalled at page ${pagesFetched + 1} (HTTP 401, public demo API flaky), so the sample was supplemented with ${supplementSources.join(", ")} (deduplicated by address). Supplements skew the sample young: new_pools are brand-new launches and trending_pools are hot right now.`
      : "");

  const snapshot = {
    generated_at: nowIso,
    mode: "sample",
    api: "CoinGecko public demo API (no key)",
    methodology,
    sample_size: pools.length,
    pages_fetched: pagesFetched,
    thresholds: { min_reserve_usd: MIN_RESERVE_USD },
    as_of: nowIso,
    age_buckets: buckets,
    cohorts_7d_30d_note:
      "True launch cohorts (every pool created 7 / 30 days ago) require megafilter — see scripts/fetch-cohorts.mjs --mode megafilter. Not available on the public demo API.",
    venues: VENUES,
    top_pools: topPools(pools, 10),
    totals: {
      pools: pools.length,
      retained: retainedTotal,
      overall_rate: rate(retainedTotal, pools.length),
    },
  };

  mkdirSync(join(ROOT, "data"), { recursive: true });
  atomicWrite(args.out, JSON.stringify(snapshot, null, 2));
  console.log(`\nDONE sample: ${pools.length} pools, ${pagesFetched} pages, retained ${retainedTotal} (${(rate(retainedTotal, pools.length) * 100).toFixed(1)}%)${supplementSources.length ? ` [supplemented: ${supplementSources.join(", ")}]` : ""}`);
  console.log(`dex ids seen: ${[...dexIds].sort().join(", ") || "(none)"}`);
  if (withoutCreatedAt) console.log(`pools without pool_created_at (excluded from buckets): ${withoutCreatedAt}`);
  if (stoppedReason) console.log(`NOTE: ${stoppedReason} — snapshot reports only what was actually fetched.`);
  console.log(`wrote ${args.out}`);
  return snapshot;
}

// ------------------------------------------------------ mode: megafilter
// All Pro calls go through the custom.coingecko helper. The Analyst key
// lives in the Secure Vault; the helper swaps a surrogate for the real key
// only on the approved request to pro-api.coingecko.com. This script never
// sees, stores, or logs the key — no .env, no COINGECKO_API_KEY.
//
// Endpoint (verified live 10 Dec 2026):
//   GET /api/v3/onchain/pools/megafilter?networks=solana&sort=pool_created_at_desc&page=N
// The network-scoped path /onchain/networks/solana/pools/megafilter 404s.
// pool_age_min / pool_age_max are IGNORED by the API (verified live: with
// pool_age_min=168&max=192 the response still contained minute-old pools).
// So cohorts are found by BINARY SEARCH over pages sorted by
// pool_created_at DESC: find the page range whose pool_created_at falls in
// the cohort window, then sample ~500 pools evenly across that range.
// Windows: 7d = created 2026-12-03..2026-12-04, 30d = created 2026-11-10..2026-11-11.
let helperCalls = 0; // live helper invocations in this run (1 = 1 Pro API call)
let megaPagesLive = 0; // megafilter pages fetched live (not from cache)
let megaLastCallAt = 0;

async function callHelper(path, params, label) {
  // One helper invocation = one Pro API call. Retry max 3x with
  // exponential backoff; min 0.5 s between calls (500 RPM allowance).
  let attempt = 0;
  for (;;) {
    const wait = MEGA_DELAY_MS - (Date.now() - megaLastCallAt);
    if (wait > 0) await sleep(wait);
    megaLastCallAt = Date.now();
    helperCalls++;
    const paramArgs = Object.entries(params).map(([k, v]) => `${k}=${v}`);
    try {
      const { stdout } = await execFileAsync("python3", [HELPER, path, ...paramArgs], {
        timeout: 65000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch (err) {
      attempt++;
      const detail = String(err.stderr || err.message || "").slice(0, 300);
      if (attempt > MAX_RETRIES) {
        throw new Error(`${label}: helper failed after ${MAX_RETRIES} retries: ${detail}`);
      }
      console.warn(`  [${label}] helper error (${detail}), retry ${attempt}/${MAX_RETRIES} in ${2 ** attempt}s`);
      await sleep(2 ** attempt * 1000);
    }
  }
}

async function fetchMegaPage(page) {
  const name = `megafilter-page-${String(page).padStart(6, "0")}.json`;
  const cached = readCache(name);
  if (cached) return cached;
  const json = await callHelper(
    MEGA_PATH,
    { networks: NETWORK, sort: "pool_created_at_desc", page },
    `megafilter p${page}`
  );
  megaPagesLive++;
  writeCache(name, json);
  return json;
}

function pageFirstMs(json) {
  const d = json.data || [];
  return d.length ? Date.parse(d[0].attributes?.pool_created_at) : null;
}

function pageLastMs(json) {
  const d = json.data || [];
  return d.length ? Date.parse(d[d.length - 1].attributes?.pool_created_at) : null;
}

// Smallest page P such that (useFirst ? firstCreated(P) : lastCreated(P)) < tsMs.
// Pages are sorted pool_created_at DESC, so the accessor is monotonically
// non-increasing in P (modulo ties and list drift as new pools arrive
// during the run — the final per-pool window filter makes that harmless).
async function findFirstPageOlderThan(tsMs, useFirst) {
  const accessor = useFirst ? pageFirstMs : pageLastMs;
  const isOlder = async (page) => {
    const ms = accessor(await fetchMegaPage(page));
    return ms === null || ms < tsMs; // empty page = past the end of the list
  };
  if (await isOlder(1)) return 1;
  let lo = 1; // not older
  let hi = 2;
  while (!(await isOlder(hi))) {
    lo = hi;
    hi *= 2;
    if (hi > MAX_MEGA_PAGE) throw new Error(`binary search exceeded max page ${MAX_MEGA_PAGE}`);
  }
  // invariant: isOlder(lo) false, isOlder(hi) true; smallest true in (lo, hi]
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await isOlder(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

async function collectWindow(def, targetN) {
  const wsMs = Date.parse(def.windowStart);
  const weMs = Date.parse(def.windowEnd);
  console.log(`\n${def.key} (${def.label}): created ${def.windowStart} .. ${def.windowEnd}`);
  const startPage = await findFirstPageOlderThan(weMs, false); // first page reaching into the window
  const firstOlder = await findFirstPageOlderThan(wsMs, true); // first page fully older than window
  const lastPage = firstOlder - 1;
  const span = Math.max(0, lastPage - startPage + 1);
  console.log(`  window pages ${startPage}..${lastPage} (span ${span} pages)`);
  if (span <= 0) return { pools: [], startPage, lastPage, span, pagesSampled: 0 };
  const wantPages = Math.ceil(targetN / PAGE_SIZE);
  let pages = [];
  if (span <= wantPages) {
    for (let p = startPage; p <= lastPage; p++) pages.push(p);
  } else {
    // Evenly spaced pages across the window (systematic sample).
    const step = span / wantPages;
    for (let i = 0; i < wantPages; i++) pages.push(startPage + Math.floor(i * step));
    pages = [...new Set(pages)];
  }
  // WIDENING PASS (added 10 Dec 2026): the megafilter list is NOT strictly
  // sorted by pool_created_at — verified live in the 30d range, where Nov 9
  // and Nov 10 blocks interleave across pages 18434..18447 and the same
  // pool can appear on two pages (60 duplicates in 500 slots). Binary
  // search alone can therefore miss in-window pools just outside the found
  // range. Scan outward from both ends until 10 consecutive pages yield
  // zero NEW in-window pools (cap 40 pages per side), and take every
  // in-window pool found there too (deduplicated by address).
  const widened = { below: [], above: [] };
  const scanSide = async (from, dir) => {
    const found = [];
    let zeros = 0;
    let p = from;
    let fetched = 0;
    while (zeros < 10 && fetched < 40) {
      if (p < 1 || p > MAX_MEGA_PAGE) break;
      const json = await fetchMegaPage(p);
      fetched++;
      let fresh = 0;
      for (const raw of json.data || []) {
        const pool = normalizePool(raw);
        const t = Date.parse(pool.created_at);
        if (!Number.isFinite(t) || t < wsMs || t >= weMs) continue;
        if (pool.address && !seenGlobal.has(pool.address)) fresh++;
      }
      if (fresh > 0) {
        zeros = 0;
        found.push(p);
      } else {
        zeros++;
      }
      p += dir;
    }
    return found;
  };
  // NOTE: seenGlobal is populated by the main fetch loop below; widening
  // needs it, so run widening AFTER the main loop (see below).
  const seen = new Set();
  const pools = [];
  for (const p of pages) {
    const json = await fetchMegaPage(p);
    for (const raw of json.data || []) {
      const pool = normalizePool(raw);
      if (!pool.address || seen.has(pool.address)) continue;
      const t = Date.parse(pool.created_at);
      if (!Number.isFinite(t) || t < wsMs || t >= weMs) continue;
      seen.add(pool.address);
      pools.push(pool);
    }
  }
  const seenGlobal = seen;
  widened.below = await scanSide(startPage - 1, -1);
  widened.above = await scanSide(lastPage + 1, 1);
  for (const p of [...widened.below, ...widened.above]) {
    const json = await fetchMegaPage(p);
    for (const raw of json.data || []) {
      const pool = normalizePool(raw);
      if (!pool.address || seen.has(pool.address)) continue;
      const t = Date.parse(pool.created_at);
      if (!Number.isFinite(t) || t < wsMs || t >= weMs) continue;
      seen.add(pool.address);
      pools.push(pool);
    }
  }
  console.log(`  sampled ${pools.length} pools from ${pages.length} pages (target ~${targetN})${widened.below.length || widened.above.length ? ` + widened ${widened.below.length + widened.above.length} pages` : ""}`);
  return { pools, startPage, lastPage, span, pagesSampled: pages.length + widened.below.length + widened.above.length, widened };
}

function cohortVenueAgg(pools) {
  const byVenue = emptyVenueAgg();
  for (const p of pools) {
    const v = byVenue[p.venue];
    v.pools++;
    if (isRetained(p)) v.retained++;
  }
  for (const v of VENUES) byVenue[v].rate = rate(byVenue[v].retained, byVenue[v].pools);
  return byVenue;
}

// OHLCV cross-check on the top survivors by h24 volume: pull the last 2
// daily candles and confirm recent trading actually happened. Retention
// itself is still defined by reserve/volume/fdv fields.
async function ohlcvCheck(pools, label) {
  const top = [...pools]
    .filter(isRetained)
    .sort((a, b) => b.volume_24h_usd - a.volume_24h_usd)
    .slice(0, OHLCV_CHECK_POOLS);
  let checked = 0;
  let active = 0;
  const details = [];
  for (const p of top) {
    if (!p.address) continue;
    const name = `ohlcv-${p.address.slice(0, 8)}.json`;
    try {
      let json = readCache(name);
      if (!json) {
        json = await callHelper(
          `/api/v3/onchain/networks/${NETWORK}/pools/${p.address}/ohlcv/day`,
          { aggregate: 1, limit: 2 },
          `ohlcv ${p.address.slice(0, 8)}`
        );
        writeCache(name, json);
      }
      checked++;
      const candles = json?.data?.attributes?.ohlcv_list || [];
      const last = candles[candles.length - 1];
      const vol = last ? num(last[5]) : 0;
      if (vol > 0) active++;
      details.push({ name: p.name, address: p.address, last_candle_volume_usd: vol });
    } catch (err) {
      console.warn(`  OHLCV check failed for ${p.address}: ${err.message}`);
    }
  }
  console.log(`  OHLCV ${label}: ${active}/${checked} top survivors have a recent daily candle with volume > 0`);
  return { checked, active, details };
}

async function runMegafilter(args) {
  const targetN = args.target || TARGET_COHORT_POOLS;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cohortDefs = [
    {
      key: "7d",
      label: "launched 3–4 Dec 2026",
      window: "2026-12-03T00:00Z/2026-12-04T00:00Z",
      windowStart: "2026-12-03T00:00:00Z",
      windowEnd: "2026-12-04T00:00:00Z",
    },
    {
      key: "30d",
      label: "launched 10–11 Nov 2026",
      window: "2026-11-10T00:00Z/2026-11-11T00:00Z",
      windowStart: "2026-11-10T00:00:00Z",
      windowEnd: "2026-11-11T00:00:00Z",
    },
  ];

  const cohorts = {};
  const runStats = {};
  const allPools = [];
  const dexIds = new Set();

  for (const def of cohortDefs) {
    const { pools, startPage, lastPage, span, pagesSampled, widened } = await collectWindow(def, targetN);
    for (const p of pools) if (p.dex_id) dexIds.add(p.dex_id);
    const survived = pools.filter(isRetained).length;
    const survivedV1 = pools.filter(isRetainedV1).length; // previous def, for the flip count
    // Pump anomaly, re-verified on Pro data:
    // - rescuedByFdv: pump pools with reserve < $1000 that survive only via the fdv leg
    // - absurdFdv: pools with fdv >= $1B but h24 volume < $100 (blocked by the volume floor)
    // - nullReserve: pools whose reserve_in_usd is null in the raw response
    const pumpPools = pools.filter((p) => p.venue === "pump");
    const rescuedByFdv = pumpPools.filter(
      (p) => isRetained(p) && p.reserve_usd < MIN_RESERVE_USD && p.fdv_usd >= MIN_FDV_USD
    );
    const absurdFdv = pools.filter((p) => p.fdv_usd >= 1e9 && p.volume_24h_usd < MIN_VOLUME_USD);
    const nullReserve = pools.filter((p) => p.reserve_usd === 0 && p.fdv_usd >= MIN_FDV_USD);
    const anomalyExamples = rescuedByFdv
      .sort((a, b) => b.volume_24h_usd - a.volume_24h_usd)
      .slice(0, 3)
      .map((p) => ({
        name: p.name,
        address: p.address,
        reserve_usd: p.reserve_usd,
        fdv_usd: p.fdv_usd,
        volume_24h_usd: p.volume_24h_usd,
      }));

    cohorts[def.key] = {
      sampled: pools.length,
      survived,
      rate: rate(survived, pools.length),
      by_venue: cohortVenueAgg(pools),
      window: def.window,
    };
    runStats[def.key] = {
      label: def.label,
      window: def.window,
      window_pages: `${startPage}..${lastPage} (span ${span})`,
      pages_sampled: pagesSampled,
      widened_pages_below: widened.below,
      widened_pages_above: widened.above,
      sampled: pools.length,
      survived,
      survived_under_previous_definition_vol_gt_0: survivedV1,
      rate: rate(survived, pools.length),
      pump_pools: pumpPools.length,
      pump_rescued_by_fdv_leg: rescuedByFdv.length,
      pools_with_absurd_fdv_blocked_by_volume_floor: absurdFdv.length,
      pools_with_zero_or_null_reserve_but_fdv_ge_1000: nullReserve.length,
      anomaly_examples_rescued_by_fdv: anomalyExamples,
    };
    allPools.push(...pools);
    console.log(
      `  ${def.key}: sampled ${pools.length}, survived ${survived} (${(rate(survived, pools.length) * 100).toFixed(1)}%)` +
        ` [prev def vol>0: ${survivedV1}] | pump ${pumpPools.length}, rescued-by-fdv ${rescuedByFdv.length}, absurd-fdv blocked ${absurdFdv.length}`
    );
  }

  // OHLCV cross-check on the top 5 survivors overall (by h24 volume).
  const ohlcv = await ohlcvCheck(allPools, "top survivors");

  // Age buckets over the union (same schema as sample mode, for the UI).
  const { buckets, withoutCreatedAt, retainedTotal } = aggregate(allPools, nowMs);

  const snapshot = {
    generated_at: nowIso,
    mode: "megafilter",
    api: "CoinGecko Pro API (Analyst key via custom.coingecko helper)",
    methodology:
      `True launch cohorts from CoinGecko onchain /api/v3/onchain/pools/megafilter (networks=solana, sort=pool_created_at_desc). ` +
      `pool_age_min/max are ignored by the API, so each cohort window was located by binary search over pages and sampled evenly across it: 7d = pools created 2026-12-03..2026-12-04, 30d = pools created 2026-11-10..2026-11-11 (see cohorts). ` +
      `The megafilter list is not strictly sorted by pool_created_at (Nov 9 and Nov 10 blocks interleave; the same pool can appear on two pages), so each window was widened outward until 10 consecutive pages yielded zero new in-window pools, and all pools were deduplicated by address. ` +
      `Retained (survived) = h24 volume_usd >= 100 AND (reserve_in_usd >= 1000 OR fdv_usd >= 1000), measured at fetch time. ` +
      `The fdv leg exists because reserve_in_usd does not reflect pump.fun bonding-curve / migrated-pool liquidity (raw: reserve ~$0 with fdv $5.9M and h24 volume $50.9M); the $100 volume floor exists because fdv_usd can be absurd (raw: fdv $6.5B with h24 volume $0.10). ` +
      `CAVEAT: the 7d and 30d rates are not directly comparable. The 7d window holds ~26,800 indexed pools (1,340 pages) while the 30d window holds only ~229 indexed pools — either launches exploded ~50x in three weeks, or the index drops dead pools over time (or both). If the index prunes, the 30d rate is an upper bound. The 7d rate (systematic sample, clean ordering) is the more trustworthy number. ` +
      `This is a systematic sample of ~500 pools per 24h launch window, NOT a census of every pool launched that day; pools that vanished from the CoinGecko index are missed, so rates are an upper bound on true survival.`,
    sample_size: allPools.length,
    pages_fetched: megaPagesLive,
    thresholds: { min_reserve_usd: MIN_RESERVE_USD },
    as_of: nowIso,
    age_buckets: buckets,
    cohorts,
    cohorts_7d_30d_note:
      "True launch cohorts from megafilter — see the cohorts object (7d and 30d).",
    venues: VENUES,
    top_pools: topPools(allPools, 10),
    totals: {
      pools: allPools.length,
      retained: retainedTotal,
      overall_rate: rate(retainedTotal, allPools.length),
    },
  };

  mkdirSync(join(ROOT, "data"), { recursive: true });
  atomicWrite(args.out, JSON.stringify(snapshot, null, 2));
  const runSummary = {
    generated_at: nowIso,
    mode: "megafilter",
    helper_calls_live: helperCalls,
    megafilter_pages_fetched_live: megaPagesLive,
    target_pools_per_cohort: targetN,
    cohorts: runStats,
    ohlcv_top_survivors: ohlcv,
    dex_ids_seen: [...dexIds].sort(),
    pools_without_created_at: withoutCreatedAt,
  };
  atomicWrite(join(ROOT, "hidden_files", "megafilter-run.json"), JSON.stringify(runSummary, null, 2));
  console.log(`\nDONE megafilter: ${allPools.length} pools across both cohorts, retained ${retainedTotal} (${(rate(retainedTotal, allPools.length) * 100).toFixed(1)}%)`);
  console.log(`dex ids seen: ${[...dexIds].sort().join(", ") || "(none)"}`);
  console.log(`helper calls (live Pro API calls): ${helperCalls} (megafilter pages live: ${megaPagesLive}, OHLCV: ${ohlcv.checked})`);
  if (withoutCreatedAt) console.log(`pools without pool_created_at (excluded from buckets): ${withoutCreatedAt}`);
  console.log(`wrote ${args.out}`);
  console.log(`wrote hidden_files/megafilter-run.json`);
  return snapshot;
}

// ------------------------------------------------------------------ main
const args = parseArgs(process.argv.slice(2));
mkdirSync(CACHE_DIR, { recursive: true });
try {
  if (args.mode === "sample") await runSample(args);
  else await runMegafilter(args);
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}
