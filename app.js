/* Launchpad Survival dashboard — no external dependencies.
   All figures come from data/snapshot.json (fallback: data/snapshot.fixture.json).
   Live pools come from the public CoinGecko Onchain API, cached 5 min. */
(function () {
  "use strict";

  var VENUES = ["pump", "raydium", "meteora", "orca", "other"];
  var VENUE_COLORS = {
    pump: "#f85149", raydium: "#58a6ff", meteora: "#d2a8ff",
    orca: "#3fb950", other: "#8b949e"
  };
  var VENUE_LABELS = {
    pump: "Pump.fun", raydium: "Raydium", meteora: "Meteora",
    orca: "Orca", other: "Other"
  };
  var LIVE_CACHE_MS = 5 * 60 * 1000;
  var CG = "https://api.coingecko.com/api/v3/onchain";

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function pct(x) { return (x * 100).toFixed(1) + "%"; }
  function num(n) { return Number(n).toLocaleString("en-US"); }
  function usd(n) {
    return "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
  }
  function fmtTime(iso) {
    if (!iso) return "unknown";
    var d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString("en-GB", {
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", timeZoneName: "short"
    });
  }
  function shortAddr(a) {
    return a && a.length > 14 ? a.slice(0, 6) + "…" + a.slice(-4) : (a || "—");
  }

  /* ---------- snapshot ---------- */
  function loadSnapshot() {
    return fetch("data/snapshot.json")
      .then(function (r) { if (!r.ok) throw new Error("no snapshot.json"); return r.json(); })
      .then(function (d) { return { data: d, fixture: false }; })
      .catch(function () {
        return fetch("data/snapshot.fixture.json")
          .then(function (r) { if (!r.ok) throw new Error("no fixture either"); return r.json(); })
          .then(function (d) { return { data: d, fixture: true }; });
      });
  }

  function renderSnapshot(snap, isFixture) {
    var mode = snap.mode || "sample";
    var badge = $("mode-badge");
    badge.textContent = mode === "megafilter" ? "Full-cohort mode (megafilter)" : "Sample mode";
    badge.classList.add(mode === "megafilter" ? "megafilter" : "sample");
    $("snapshot-time").textContent =
      "Snapshot: " + fmtTime(snap.as_of || snap.generated_at);
    $("data-source-note").textContent =
      "Source: " + (snap.api || "CoinGecko Onchain API") +
      " · pages fetched: " + num(snap.pages_fetched || 0);
    $("fixture-banner").hidden = !isFixture;
    if (isFixture) {
      $("data-source-note").textContent += " · FIXTURE — example numbers";
    }

    var t = snap.totals || {};
    var pools = t.pools != null ? t.pools : snap.sample_size || 0;
    var retained = t.retained != null ? t.retained : 0;
    var rate = t.overall_rate != null ? t.overall_rate : (pools ? retained / pools : 0);
    $("kpi-pools").textContent = num(pools);
    $("kpi-pools-sub").textContent = num(retained) + " still retained";
    $("kpi-rate").textContent = pct(rate);
    $("kpi-rate-sub").textContent =
      "still trading: 24h vol ≥ $100, reserve/FDV ≥ " +
      usd((snap.thresholds || {}).min_reserve_usd || 1000);
    var venues = snap.venues && snap.venues.length ? snap.venues : VENUES;
    $("kpi-venues").textContent = venues.length;
    $("kpi-venues-sub").textContent = venues.map(function (v) {
      return VENUE_LABELS[v] || v;
    }).join(", ");
    $("threshold-label").textContent =
      usd((snap.thresholds || {}).min_reserve_usd || 1000);

    renderChart(snap.age_buckets || [], venues);
    renderVenueTable(snap.age_buckets || [], venues);
    renderCohorts(snap.cohorts || null, venues);
    renderTopPools(snap.top_pools || []);
    $("methodology-text").textContent =
      snap.methodology || "Snapshot produced from CoinGecko Onchain API pool data.";
    $("cohort-note").innerHTML = "<strong>Full cohorts:</strong> " +
      esc(snap.cohorts_7d_30d_note ||
        "Full 7-day and 30-day launch cohorts need the Analyst API key (megafilter).");
  }

  /* ---------- launch cohorts (megafilter mode) ---------- */
  function renderCohorts(cohorts, venues) {
    var section = $("cohorts-section");
    if (!cohorts || (!cohorts["7d"] && !cohorts["30d"])) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    var labels = { "7d": "7-day cohort", "30d": "30-day cohort" };
    var html = ["7d", "30d"].map(function (key) {
      var c = cohorts[key];
      if (!c) return "";
      var rate = c.rate != null ? c.rate : (c.sampled ? c.survived / c.sampled : 0);
      var venueLines = venues.map(function (v) {
        var cell = (c.by_venue || {})[v];
        if (!cell) return "";
        return "<li><span>" + esc(VENUE_LABELS[v] || v) + "</span><span>" +
          pct(cell.rate != null ? cell.rate : 0) + " (" + num(cell.survived || cell.retained || 0) +
          "/" + num(cell.pools || 0) + ")</span></li>";
      }).join("");
      return '<div class="cohort-card"><h3>' + esc(labels[key]) + "</h3>" +
        '<div class="cohort-rate">' + pct(rate) + "</div>" +
        '<div class="cohort-sub">' + num(c.survived || 0) + " of " + num(c.sampled || 0) +
        " sampled pools still trading</div>" +
        '<div class="cohort-sub">Launched: ' + esc(c.window || "") + "</div>" +
        '<ul class="cohort-venues">' + venueLines + "</ul></div>";
    }).join("");
    $("cohorts-grid").innerHTML = html;
  }

  /* ---------- chart: hand-built grouped SVG bars ---------- */
  function renderChart(buckets, venues) {
    var chart = $("chart");
    var legend = $("chart-legend");
    if (!buckets.length) { chart.textContent = "No bucket data in snapshot."; return; }

    var W = 900, H = 340, padL = 46, padB = 34, padT = 26, padR = 12;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var groupW = plotW / buckets.length;
    var barW = Math.min(26, (groupW * 0.72) / venues.length);
    var innerW = barW * venues.length;
    var svg = [];
    svg.push('<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Survival rate by pool age and venue">');
    // gridlines + y labels
    [0, 0.25, 0.5, 0.75, 1].forEach(function (v) {
      var y = padT + plotH * (1 - v);
      svg.push('<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y +
        '" stroke="#2b3442" stroke-width="1"/>');
      svg.push('<text x="' + (padL - 8) + '" y="' + (y + 4) + '" fill="#9aa7b8" font-size="12" text-anchor="end">' +
        Math.round(v * 100) + "%</text>");
    });
    buckets.forEach(function (b, i) {
      var gx = padL + i * groupW + (groupW - innerW) / 2;
      venues.forEach(function (v, j) {
        var cell = (b.by_venue || {})[v];
        var rate = cell ? cell.rate : 0;
        var h = Math.max(0, plotH * rate);
        var x = gx + j * barW;
        var y = padT + plotH - h;
        svg.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' +
          (barW - 2) + '" height="' + h.toFixed(1) + '" rx="2" fill="' +
          (VENUE_COLORS[v] || "#8b949e") + '"><title>' +
          esc(VENUE_LABELS[v] || v) + " · " + esc(b.label) + ": " + pct(rate) +
          " (" + (cell ? num(cell.retained) + "/" + num(cell.pools) : "no data") + ")</title></rect>");
        if (rate > 0.12) {
          svg.push('<text x="' + (x + (barW - 2) / 2).toFixed(1) + '" y="' + (y - 4) +
            '" fill="#e6edf3" font-size="11" text-anchor="middle">' + Math.round(rate * 100) + "</text>");
        }
      });
      var lx = padL + i * groupW + groupW / 2;
      svg.push('<text x="' + lx.toFixed(1) + '" y="' + (H - 10) +
        '" fill="#9aa7b8" font-size="12" text-anchor="middle">' + esc(b.label) +
        " (" + num(b.pools) + " pools)</text>");
    });
    svg.push("</svg>");
    chart.innerHTML = svg.join("");
    legend.innerHTML = venues.map(function (v) {
      return '<span><span class="swatch" style="background:' +
        (VENUE_COLORS[v] || "#8b949e") + '"></span>' + esc(VENUE_LABELS[v] || v) + "</span>";
    }).join("");
  }

  /* ---------- venue table ---------- */
  function renderVenueTable(buckets, venues) {
    var agg = {};
    venues.forEach(function (v) { agg[v] = { pools: 0, retained: 0 }; });
    buckets.forEach(function (b) {
      venues.forEach(function (v) {
        var c = (b.by_venue || {})[v];
        if (c) { agg[v].pools += c.pools || 0; agg[v].retained += c.retained || 0; }
      });
    });
    var rows = venues.map(function (v) {
      var a = agg[v];
      var rate = a.pools ? a.retained / a.pools : 0;
      return "<tr><td>" + esc(VENUE_LABELS[v] || v) + "</td>" +
        '<td class="num">' + num(a.pools) + "</td>" +
        '<td class="num">' + num(a.retained) + "</td>" +
        '<td class="num">' + pct(rate) + "</td>" +
        '<td><div class="bar-track"><div class="bar-fill" style="width:' +
        (rate * 100).toFixed(1) + "%;background:" + (VENUE_COLORS[v] || "#8b949e") +
        '"></div></div></td></tr>';
    }).join("");
    document.querySelector("#venue-table tbody").innerHTML = rows ||
      '<tr><td colspan="5">No venue data in snapshot.</td></tr>';
  }

  /* ---------- top pools ---------- */
  function renderTopPools(pools) {
    var rows = pools.slice(0, 10).map(function (p) {
      return "<tr><td><strong>" + esc(p.name || "—") + "</strong><br>" +
        '<span class="addr">' + esc(shortAddr(p.address)) + "</span></td>" +
        "<td>" + esc(VENUE_LABELS[p.venue] || p.venue || "—") + "</td>" +
        "<td>" + esc((p.created_at || "").slice(0, 10) || "—") + "</td>" +
        '<td class="num">' + usd(p.reserve_usd || 0) + "</td>" +
        '<td class="num">' + usd(p.volume_24h_usd || 0) + "</td>" +
        '<td class="num">' + usd(p.fdv_usd || 0) + "</td></tr>";
    }).join("");
    document.querySelector("#top-table tbody").innerHTML = rows ||
      '<tr><td colspan="6">No top pools in snapshot.</td></tr>';
  }

  /* ---------- live section ---------- */
  function cacheGet(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (Date.now() - obj.ts > LIVE_CACHE_MS) return null;
      return obj.data;
    } catch (e) { return null; }
  }
  function cacheSet(key, data) {
    try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data: data })); } catch (e) {}
  }
  function poolLine(p) {
    var attrs = p.attributes || {};
    var name = attrs.name || p.name || "Unknown pool";
    var reserve = attrs.reserve_in_usd != null ? usd(attrs.reserve_in_usd) : "—";
    var vol = attrs.volume_usd && attrs.volume_usd.h24 != null ? usd(attrs.volume_usd.h24) : "—";
    var created = attrs.pool_created_at ? " · created " + esc(attrs.pool_created_at.slice(0, 10)) : "";
    return '<li><span class="pool-name">' + esc(name) + "</span><br>" +
      '<span class="pool-meta">reserve ' + reserve + " · vol 24h " + vol + created + "</span></li>";
  }
  function renderLiveList(el, items) {
    el.innerHTML = items.length ? items.slice(0, 8).map(poolLine).join("")
      : "<li>No pools returned.</li>";
  }
  function loadLive() {
    var status = $("live-status");
    var newEl = $("live-new"), trendEl = $("live-trending");
    var cachedNew = cacheGet("ls_live_new"), cachedTrend = cacheGet("ls_live_trending");
    if (cachedNew) renderLiveList(newEl, cachedNew);
    if (cachedTrend) renderLiveList(trendEl, cachedTrend);

    function fetchOne(url, cacheKey, el) {
      var cached = cacheGet(cacheKey);
      if (cached) return Promise.resolve(cached);
      return fetch(url).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }).then(function (j) {
        var items = (j && j.data) || [];
        cacheSet(cacheKey, items);
        return items;
      }).then(function (items) { renderLiveList(el, items); return items; });
    }
    Promise.allSettled([
      fetchOne(CG + "/networks/solana/new_pools?page=1", "ls_live_new", newEl),
      fetchOne(CG + "/networks/solana/trending_pools", "ls_live_trending", trendEl)
    ]).then(function (results) {
      var ok = results.filter(function (r) { return r.status === "fulfilled"; }).length;
      var snapTime = $("snapshot-time").textContent.replace("Snapshot: ", "");
      if (ok === 2) {
        status.textContent = "Live data loaded from CoinGecko API (cached 5 min in your browser).";
        status.classList.remove("error");
      } else if (ok === 1) {
        status.textContent = "Partial live data — one CoinGecko endpoint failed; the other section is live. Snapshot below is unaffected.";
        status.classList.add("error");
      } else {
        status.textContent = "Live data unavailable — showing snapshot from " + snapTime + ".";
        status.classList.add("error");
        if (!cachedNew) newEl.innerHTML = "<li>Live data unavailable.</li>";
        if (!cachedTrend) trendEl.innerHTML = "<li>Live data unavailable.</li>";
      }
    });
  }

  /* ---------- boot ---------- */
  loadSnapshot()
    .then(function (res) { renderSnapshot(res.data, res.fixture); })
    .catch(function (e) {
      $("snapshot-time").textContent = "Could not load snapshot data.";
      console.error("snapshot load failed", e);
    })
    .then(loadLive);
})();
