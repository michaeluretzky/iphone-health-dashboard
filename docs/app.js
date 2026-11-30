/* iPhone Health dashboard. Fetches the encrypted readings file from GitHub,
   decrypts it in the browser, and renders KPIs, alerts, charts and a table. */
(() => {
  "use strict";

  const CONFIG = {
    owner: "michaeluretzky",
    repo: "iphone-health-dashboard",
    branch: "main",
    path: "data/readings.enc",
    refreshMs: 5 * 60 * 1000,
  };
  const STORE_KEY = "iphone-health-passphrase";
  const HOUR = 3600e3, DAY = 24 * HOUR;

  const $ = (s) => document.querySelector(s);
  const state = { readings: [], rangeDays: 7, demo: false, passphrase: null, charts: {}, timer: null, updated: null };

  // ---------- safe storage (blocked in some sandboxed frames) ----------
  const store = {
    get(k) { try { return window.localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); return true; } catch { return false; } },
    del(k) { try { window.localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  // ---------- theme ----------
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  let theme = store.get("iphone-health-theme") || (prefersDark ? "dark" : "light");
  const applyTheme = () => {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === "dark" ? "#0d1110" : "#f4f5f3";
  };
  applyTheme();

  // ---------- crypto ----------
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  async function decrypt(obj, passphrase) {
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: unb64(obj.salt), iterations: obj.iter },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(obj.iv) }, key, unb64(obj.ct));
    let bytes = new Uint8Array(plain);
    if (obj.gzip) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  async function fetchEncrypted() {
    const api = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.repo}/contents/${CONFIG.path}?ref=${CONFIG.branch}&t=${Date.now()}`;
    try {
      const res = await fetch(api, { headers: { Accept: "application/vnd.github.raw+json" }, cache: "no-store" });
      if (res.status === 404) return null;
      if (res.ok) return await res.json();
    } catch { /* fall through to raw host */ }
    const raw = `https://raw.githubusercontent.com/${CONFIG.owner}/${CONFIG.repo}/${CONFIG.branch}/${CONFIG.path}?t=${Date.now()}`;
    const res = await fetch(raw, { cache: "no-store" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Could not load data (HTTP ${res.status}).`);
    return res.json();
  }

  // ---------- demo data ----------
  function demoReadings() {
    const out = [];
    const now = Date.now();
    const start = now - 120 * DAY;
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    let level = 80, cycles = 312, free = 61.4;
    for (let t = start; t <= now; t += 90 * 60e3 + rnd() * 40 * 60e3) {
      const d = new Date(t), h = d.getHours();
      const plugged = h >= 0 && h < 7; // overnight charging
      const midday = h === 13 && rnd() < 0.35;
      if (plugged || midday) level = Math.min(100, level + 28 + rnd() * 10);
      else level = Math.max(4, level - (3 + rnd() * 5.5) * 1.7);
      const charging = (plugged || midday) && level < 100;
      out.push({ ts: d.toISOString(), source: "phone", battery_level: Math.round(level), charging,
        connected: plugged || midday, brightness: Math.round(35 + rnd() * 50), ios: "26.1", model: "iPhone" });
    }
    for (let t = start + 8 * HOUR; t <= now; t += DAY) {
      const f = (t - start) / (now - start);
      cycles += 0.75 + rnd() * 0.5;
      free = Math.max(9, free - 0.12 - rnd() * 0.2 + (rnd() < 0.04 ? 6 : 0));
      const health = 91.6 - f * 2.9 + (rnd() - 0.5) * 0.3;
      out.push({ ts: new Date(t + rnd() * 3 * HOUR).toISOString(), source: "mac", battery_level: Math.round(55 + rnd() * 40),
        charging: rnd() < 0.5, connected: true, health_pct: Math.round(health * 10) / 10, cycle_count: Math.round(cycles),
        design_mah: 3349, max_mah: Math.round(3349 * health / 100), temp_c: Math.round((27 + rnd() * 8 + (rnd() < 0.05 ? 6 : 0)) * 10) / 10,
        voltage_mv: Math.round(3900 + rnd() * 300), storage_total_gb: 256, storage_free_gb: Math.round(free * 100) / 100,
        ios: "26.1", model: "iPhone 15 Pro" });
    }
    out.push({ ts: new Date(now - 20 * DAY).toISOString(), source: "manual", health_pct: 90, cycle_count: Math.round(cycles - 15) });
    return out.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  // ---------- metrics ----------
  const tms = (r) => r._t ?? (r._t = Date.parse(r.ts));
  const has = (r, k) => r[k] !== undefined && r[k] !== null;
  const lastWith = (rows, k) => { for (let i = rows.length - 1; i >= 0; i--) if (has(rows[i], k)) return rows[i]; return null; };
  const firstWith = (rows, k) => rows.find((r) => has(r, k)) || null;
  const fmt = (n, d = 0) => (n === null || n === undefined || !isFinite(n) ? "—" : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  function rangeRows() {
    if (!state.rangeDays) return state.readings;
    const from = Date.now() - state.rangeDays * DAY;
    return state.readings.filter((r) => tms(r) >= from);
  }
  function prevRangeRows() {
    if (!state.rangeDays) return [];
    const to = Date.now() - state.rangeDays * DAY, from = to - state.rangeDays * DAY;
    return state.readings.filter((r) => tms(r) >= from && tms(r) < to);
  }
  const rangeLabel = () => (state.rangeDays === 0 ? "All time" : state.rangeDays === 1 ? "Last 24H" : `Last ${state.rangeDays}D`);

  // Drain: % lost per hour between consecutive unplugged readings.
  function drainSegments(rows) {
    const pts = rows.filter((r) => has(r, "battery_level"));
    const segs = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      if (a.charging === true || b.charging === true || a.connected === true || b.connected === true) continue;
      if (a.charging === undefined && a.connected === undefined) continue;
      const hrs = (tms(b) - tms(a)) / HOUR;
      const drop = a.battery_level - b.battery_level;
      if (hrs < 0.2 || hrs > 12 || drop < 0) continue;
      segs.push({ t: tms(b), hrs, drop });
    }
    return segs;
  }
  function avgDrain(rows) {
    const s = drainSegments(rows);
    const hrs = s.reduce((a, x) => a + x.hrs, 0);
    return hrs >= 1 ? s.reduce((a, x) => a + x.drop, 0) / hrs : null;
  }
  function chargeEvents(rows) {
    const pts = rows.filter((r) => r.connected !== undefined || r.charging !== undefined);
    const ev = [];
    let prev = null;
    for (const r of pts) {
      const on = r.connected === true || r.charging === true;
      if (on && prev === false) ev.push(tms(r));
      prev = on;
    }
    return ev;
  }
  function linreg(points) { // points: [{x, y}], x in ms
    const n = points.length;
    if (n < 2) return null;
    const mx = points.reduce((a, p) => a + p.x, 0) / n, my = points.reduce((a, p) => a + p.y, 0) / n;
    let num = 0, den = 0;
    for (const p of points) { num += (p.x - mx) * (p.y - my); den += (p.x - mx) ** 2; }
    if (!den) return null;
    const slope = num / den;
    return { slope, intercept: my - slope * mx };
  }
  function projectDate(rows, key, target, minSpanDays = 14) {
    const pts = rows.filter((r) => has(r, key)).map((r) => ({ x: tms(r), y: r[key] }));
    if (pts.length < 3 || pts[pts.length - 1].x - pts[0].x < minSpanDays * DAY) return null;
    const fit = linreg(pts);
    if (!fit || fit.slope === 0) return null;
    const x = (target - fit.intercept) / fit.slope;
    return { date: x, perMonth: fit.slope * 30 * DAY };
  }
  const usedPct = (r) => (r && has(r, "storage_total_gb") && has(r, "storage_free_gb") ? (1 - r.storage_free_gb / r.storage_total_gb) * 100 : null);

  function ago(t) {
    if (!t) return "never";
    const s = (Date.now() - t) / 1000;
    if (s < 90) return "just now";
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }
  const dateStr = (t, opts = { month: "short", day: "numeric", year: "numeric" }) => new Date(t).toLocaleDateString(undefined, opts);

  // ---------- render ----------
  const ICONS = {
    bad: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>',
    warn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
    info: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
    ok: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7"/></svg>',
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function buildAlerts(all, rows) {
    const a = [];
    const h = lastWith(all, "health_pct");
    if (h) {
      if (h.health_pct < 80) a.push(["bad", "Battery health below 80%", `At ${fmt(h.health_pct, 1)}%. Apple considers replacement at this point.`]);
      else if (h.health_pct < 85) a.push(["warn", "Battery health under 85%", `At ${fmt(h.health_pct, 1)}%. Plan for a replacement.`]);
    }
    const s = lastWith(all, "storage_free_gb");
    const upRaw = usedPct(s);
    const up = upRaw === null ? null : Math.round(upRaw);
    if (up !== null) {
      if (up >= 95) a.push(["bad", "Storage almost full", `${fmt(s.storage_free_gb, 1)} GB free. Updates and photos may fail.`]);
      else if (up >= 85) a.push(["warn", "Storage over 85% used", `${fmt(s.storage_free_gb, 1)} GB free.`]);
    }
    const hot = rows.filter((r) => has(r, "temp_c") && r.temp_c >= 35);
    if (hot.length) {
      const max = Math.max(...hot.map((r) => r.temp_c));
      a.push([max >= 40 ? "bad" : "warn", "High battery temperature", `${hot.length} reading${hot.length > 1 ? "s" : ""} at 35°C or more. Peak ${fmt(max, 1)}°C.`]);
    }
    const drain = avgDrain(rows);
    if (drain !== null && drain >= 8) a.push(["warn", "Fast battery drain", `${fmt(drain, 1)}% per hour unplugged. Check Battery settings for heavy apps.`]);
    const lowest = rows.filter((r) => has(r, "battery_level") && r.battery_level <= 10);
    if (lowest.length >= 3) a.push(["info", "Battery dropped to 10% or less", `${lowest.length} times in this range.`]);
    if (!state.demo) {
      const p = lastWith(all.filter((r) => r.source === "phone"), "ts");
      if (!p) a.push(["info", "No iPhone Shortcut readings yet", "Set up the Shortcut automations."]);
      else if (Date.now() - tms(p) > DAY) a.push(["warn", "iPhone Shortcut is quiet", `Last reading ${ago(tms(p))}. Check the automations.`]);
      const m = lastWith(all.filter((r) => r.source === "mac"), "ts");
      if (!m) a.push(["info", "No Mac readings yet", "Install the Mac collector for health and storage."]);
      else if (Date.now() - tms(m) > 7 * DAY) a.push(["info", "Mac collector is quiet", `Last reading ${ago(tms(m))}. Connect the iPhone to the Mac.`]);
    }
    if (!a.length) a.push(["ok", "All clear", "Battery, storage and temperature look normal."]);
    $("#alerts").innerHTML = a.map(([lvl, title, body]) =>
      `<div class="alert ${lvl}" data-testid="alert-${lvl}">${ICONS[lvl]}<div><b>${esc(title)}</b> <span>${esc(body)}</span></div></div>`).join("");
  }

  function delta(cur, prev, { digits = 1, unit = "", goodWhen = "up", suffix = "" } = {}) {
    if (cur === null || prev === null || cur === undefined || prev === undefined) return "";
    const d = cur - prev;
    const r = Math.round(d * 10 ** digits) / 10 ** digits;
    if (r === 0) return `<span class="delta flat">± 0${unit}</span>${suffix}`;
    const up = r > 0;
    const good = (up && goodWhen === "up") || (!up && goodWhen === "down");
    const cls = goodWhen === "none" ? "flat" : `${up ? "up" : "down"}-${good ? "good" : "bad"}`;
    return `<span class="delta ${cls}">${up ? "▲" : "▼"} ${fmt(Math.abs(r), digits)}${unit}</span>${suffix}`;
  }
  const meter = (pct, lvl = "") => `<div class="meter ${lvl}"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div>`;

  function buildKpis(all, rows) {
    const ctx = rangeLabel();
    const cards = [];

    const lvl = lastWith(all, "battery_level");
    const st = lvl ? (lvl.charging ? "Charging" : lvl.connected ? "Plugged in" : "On battery") : "";
    cards.push(["battery", "Battery now", lvl ? `${fmt(lvl.battery_level)}<span class="unit">%</span>` : "—", "Latest",
      lvl ? `<span>${st}</span><span>· ${ago(tms(lvl))}</span>` : "No readings",
      lvl ? meter(lvl.battery_level, lvl.battery_level <= 20 ? "bad" : lvl.battery_level <= 35 ? "warn" : "") : ""]);

    const h = lastWith(all, "health_pct"), h0 = firstWith(rows, "health_pct");
    cards.push(["health", "Battery health", h ? `${fmt(h.health_pct, 1)}<span class="unit">%</span>` : "—", ctx,
      h ? `${delta(h.health_pct, h0 && h0 !== h ? h0.health_pct : null, { unit: " pts" })}<span>${h.source === "manual" ? "From Settings" : "Measured"}</span>` : "Needs Mac or manual log",
      h ? meter(h.health_pct, h.health_pct < 80 ? "bad" : h.health_pct < 85 ? "warn" : "") : ""]);

    const c = lastWith(all, "cycle_count"), c0 = firstWith(rows, "cycle_count");
    cards.push(["cycles", "Charge cycles", c ? fmt(c.cycle_count) : "—", ctx,
      c ? `${delta(c.cycle_count, c0 && c0 !== c ? c0.cycle_count : null, { digits: 0, goodWhen: "none" })}<span>${c0 && c0 !== c ? "in range" : "Total"}</span>` : "Needs Mac or manual log", ""]);

    const s = lastWith(all, "storage_free_gb"), s0 = firstWith(rows, "storage_free_gb");
    const up = usedPct(s);
    cards.push(["storage", "Storage used", up !== null ? `${fmt(up)}<span class="unit">%</span>` : "—", ctx,
      s ? `<span>${fmt(s.storage_free_gb, 1)} GB free of ${fmt(s.storage_total_gb)}</span>${delta(s.storage_free_gb, s0 && s0 !== s ? s0.storage_free_gb : null, { unit: " GB", goodWhen: "up" })}` : "Needs Mac collector",
      up !== null ? meter(up, up >= 95 ? "bad" : up >= 85 ? "warn" : "") : ""]);

    const dr = avgDrain(rows), drPrev = avgDrain(prevRangeRows());
    cards.push(["drain", "Avg drain", dr !== null ? `${fmt(dr, 1)}<span class="unit">%/hr</span>` : "—", ctx,
      dr !== null ? `${delta(dr, drPrev, { goodWhen: "down" })}<span>≈ ${fmt(100 / dr, 0)} hrs per full charge</span>` : "Needs unplugged readings", ""]);

    const temps = rows.filter((r) => has(r, "temp_c"));
    const t = lastWith(all, "temp_c");
    const tmax = temps.length ? Math.max(...temps.map((r) => r.temp_c)) : null;
    cards.push(["temp", "Battery temp", t ? `${fmt(t.temp_c, 1)}<span class="unit">°C</span>` : "—", ctx,
      t ? `<span>Peak ${fmt(tmax, 1)}°C</span><span>· ${ago(tms(t))}</span>` : "Needs Mac collector", ""]);

    $("#kpis").innerHTML = cards.map(([id, label, value, ctxLabel, sub, extra]) => `
      <div class="kpi" data-testid="card-${id}">
        <div class="kpi-top"><span class="kpi-label">${label}</span><span class="kpi-ctx">${ctxLabel}</span></div>
        <div class="kpi-value" data-testid="text-${id}-value">${value}</div>
        <div class="kpi-sub">${sub}</div>${extra}
      </div>`).join("");
  }

  function buildSources(all) {
    const items = [
      ["phone", "iPhone Shortcut", "Battery level and charging"],
      ["mac", "Mac collector", "Health, cycles, temp, storage"],
      ["manual", "Manual health log", "Settings > Battery values"],
    ];
    $("#sources").innerHTML = items.map(([key, name, what]) => {
      const rows = all.filter((r) => r.source === key);
      const last = rows.length ? tms(rows[rows.length - 1]) : null;
      const stale = key === "phone" ? DAY : key === "mac" ? 7 * DAY : 120 * DAY;
      const cls = !last ? "info" : Date.now() - last > stale ? "warn" : "ok";
      const label = !last ? "Not set up" : Date.now() - last > stale ? "Quiet" : "Active";
      return `<li data-testid="row-source-${key}"><div><div class="src-name">${name}</div><div class="src-sub">${what} · ${rows.length} readings · last ${ago(last)}</div></div><span class="badge ${cls}">${label}</span></li>`;
    }).join("");
  }

  function buildTable(rows) {
    const recent = rows.slice(-20).reverse();
    $("#table-count").textContent = `Latest ${recent.length} of ${rows.length}`;
    const cell = (v, d, u) => (v === undefined || v === null ? '<span class="muted">—</span>' : `${fmt(v, d)}${u}`);
    $("#rows").innerHTML = recent.length ? recent.map((r, i) => `
      <tr data-testid="row-reading-${i}">
        <td>${new Date(tms(r)).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
        <td><span class="src-tag ${r.source}">${r.source}</span></td>
        <td class="r">${cell(r.battery_level, 0, "%")}</td>
        <td>${r.charging ? "Charging" : r.connected ? "Plugged in" : r.charging === false ? "On battery" : '<span class="muted">—</span>'}</td>
        <td class="r">${cell(r.health_pct, 1, "%")}</td>
        <td class="r">${cell(r.cycle_count, 0, "")}</td>
        <td class="r">${cell(r.temp_c, 1, "°")}</td>
        <td class="r">${cell(r.storage_free_gb, 1, " GB")}</td>
      </tr>`).join("") : '<tr><td colspan="8" class="muted">No readings in this range.</td></tr>';
  }

  // ---------- charts ----------
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  function timeUnit() { return state.rangeDays === 1 ? "hour" : state.rangeDays && state.rangeDays <= 7 ? "day" : state.rangeDays && state.rangeDays <= 30 ? "week" : "month"; }
  function baseOpts(yOpts = {}, extra = {}) {
    const grid = css("--border"), tick = css("--muted");
    return {
      responsive: true, maintainAspectRatio: false, animation: { duration: 350 },
      interaction: { mode: "nearest", axis: "x", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { backgroundColor: css("--surface"), titleColor: css("--text"), bodyColor: css("--text"), borderColor: grid, borderWidth: 1, padding: 10, boxPadding: 4 },
      },
      scales: {
        x: { type: "time", min: state.rangeDays ? Date.now() - state.rangeDays * DAY : undefined, max: state.rangeDays ? Date.now() : undefined,
          time: { unit: timeUnit(), tooltipFormat: "MMM d, h:mm a" }, grid: { display: false }, ticks: { color: tick, maxRotation: 0, autoSkipPadding: 18, font: { size: 11 } }, border: { color: grid } },
        y: { grid: { color: grid }, border: { display: false }, ticks: { color: tick, font: { size: 11 } }, ...yOpts },
      },
      ...extra,
    };
  }
  function setChart(id, config, hasData, emptyMsg) {
    const canvas = document.getElementById(id);
    const box = canvas.parentElement;
    box.querySelector(".nodata")?.remove();
    if (state.charts[id]) { state.charts[id].destroy(); delete state.charts[id]; }
    if (!hasData) {
      canvas.style.display = "none";
      box.insertAdjacentHTML("beforeend", `<div class="nodata">${emptyMsg}</div>`);
      return;
    }
    canvas.style.display = "";
    state.charts[id] = new Chart(canvas, config);
  }

  function buildCharts(rows) {
    const accent = css("--accent"), warn = css("--warn"), info = css("--info"), bad = css("--bad");
    const soft = (c, a) => `color-mix(in srgb, ${c} ${a}%, transparent)`;

    // Battery level: raw readings up to 14 days, daily average and low beyond that.
    const lv = rows.filter((r) => has(r, "battery_level"));
    const daily = !state.rangeDays || state.rangeDays > 14;
    let levelSets;
    if (daily) {
      const b = new Map();
      for (const r of lv) { const k = dayKey(tms(r)); const v = b.get(k) || []; v.push(r.battery_level); b.set(k, v); }
      const ks = [...b.keys()].sort();
      const dx = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d, 12).getTime(); };
      levelSets = [
        { label: "Daily average", data: ks.map((k) => ({ x: dx(k), y: Math.round(b.get(k).reduce((a, x) => a + x, 0) / b.get(k).length) })), borderColor: accent, backgroundColor: soft(accent, 14), fill: "origin", tension: 0.3, pointRadius: ks.length < 45 ? 2 : 0, borderWidth: 2 },
        { label: "Daily low", data: ks.map((k) => ({ x: dx(k), y: Math.min(...b.get(k)) })), borderColor: warn, backgroundColor: warn, borderDash: [4, 3], tension: 0.3, pointRadius: 0, borderWidth: 1.5 },
      ];
    } else {
      levelSets = [
        { label: "Battery", data: lv.map((r) => ({ x: tms(r), y: r.battery_level })), borderColor: accent, backgroundColor: soft(accent, 14), fill: "origin", tension: 0.25, pointRadius: lv.length < 60 ? 2 : 0, borderWidth: 2 },
        { label: "Plugged in", data: lv.map((r) => ({ x: tms(r), y: r.charging || r.connected ? r.battery_level : null })), borderColor: "transparent", pointBackgroundColor: info, backgroundColor: info, pointRadius: lv.length < 200 ? 3 : 2, showLine: false },
      ];
    }
    const lvOpts = baseOpts({ min: 0, max: 100, ticks: { stepSize: 25, color: css("--muted"), callback: (v) => `${v}%` } });
    lvOpts.plugins.legend = { display: true, position: "top", align: "end", labels: { color: css("--muted"), boxWidth: 10, boxHeight: 10, usePointStyle: true, font: { size: 12 } } };
    lvOpts.plugins.tooltip.callbacks = { label: (c) => ` ${c.dataset.label}: ${c.parsed.y}%` };
    if (daily) lvOpts.scales.x.time.tooltipFormat = "EEE, MMM d";
    setChart("chart-level", { type: "line", data: { datasets: levelSets }, options: lvOpts }, lv.length >= 2, "No battery readings in this range.");

    // Health + cycles
    const hp = rows.filter((r) => has(r, "health_pct"));
    const cp = rows.filter((r) => has(r, "cycle_count"));
    const hOpts = baseOpts({ position: "left", suggestedMin: 75, suggestedMax: 100, ticks: { color: css("--muted"), callback: (v) => `${v}%` } });
    hOpts.scales.y2 = { position: "right", grid: { display: false }, border: { display: false }, ticks: { color: css("--faint"), font: { size: 11 } } };
    hOpts.plugins.legend = { display: true, position: "top", align: "end", labels: { color: css("--muted"), boxWidth: 10, boxHeight: 10, usePointStyle: true, font: { size: 12 } } };
    setChart("chart-health", {
      type: "line",
      data: { datasets: [
        { label: "Health %", data: hp.map((r) => ({ x: tms(r), y: r.health_pct })), borderColor: accent, backgroundColor: accent, tension: 0.2, pointRadius: hp.length < 40 ? 2.5 : 0, borderWidth: 2, yAxisID: "y" },
        { label: "Cycles", data: cp.map((r) => ({ x: tms(r), y: r.cycle_count })), borderColor: css("--faint"), backgroundColor: css("--faint"), borderDash: [4, 4], tension: 0.2, pointRadius: 0, borderWidth: 1.5, yAxisID: "y2" },
      ] },
      options: hOpts,
    }, hp.length >= 1 || cp.length >= 1, "Health data comes from the Mac collector or the manual log.");
    const proj = projectDate(state.readings.filter((r) => tms(r) >= Date.now() - 180 * DAY), "health_pct", 80);
    const hn = $("#health-note");
    if (proj && proj.perMonth < 0 && proj.date > Date.now()) hn.innerHTML = `Losing <b>${fmt(Math.abs(proj.perMonth), 2)} pts/month</b>. At this pace it reaches 80% around <b>${dateStr(proj.date, { month: "short", year: "numeric" })}</b>.`;
    else if (proj && proj.perMonth >= 0) hn.innerHTML = "Health is holding steady.";
    else hn.textContent = hp.length ? "Needs 2+ weeks of health readings to project." : "";

    // Storage
    const sp = rows.filter((r) => has(r, "storage_free_gb") && has(r, "storage_total_gb"));
    const total = sp.length ? sp[sp.length - 1].storage_total_gb : null;
    setChart("chart-storage", {
      type: "line",
      data: { datasets: [
        { label: "Used GB", data: sp.map((r) => ({ x: tms(r), y: Math.round((r.storage_total_gb - r.storage_free_gb) * 10) / 10 })), borderColor: info, backgroundColor: soft(info, 16), fill: "origin", tension: 0.2, pointRadius: sp.length < 40 ? 2 : 0, borderWidth: 2 },
      ] },
      options: baseOpts({ min: 0, max: total || undefined, ticks: { color: css("--muted"), callback: (v) => `${v} GB` } }),
    }, sp.length >= 1, "Storage data comes from the Mac collector.");
    const sproj = projectDate(state.readings.filter((r) => tms(r) >= Date.now() - 90 * DAY), "storage_free_gb", 0, 14);
    const sn = $("#storage-note");
    if (sproj && sproj.perMonth < 0 && sproj.date > Date.now()) sn.innerHTML = `Using <b>${fmt(Math.abs(sproj.perMonth), 1)} GB/month</b>. Full around <b>${dateStr(sproj.date, { month: "short", year: "numeric" })}</b> at this pace.`;
    else if (sproj) sn.textContent = "Free space is not shrinking.";
    else sn.textContent = sp.length ? "Needs 2+ weeks of storage readings to project." : "";

    // Daily drain + charges
    const segs = drainSegments(rows);
    const byDay = new Map();
    for (const s of segs) { const k = dayKey(s.t); const v = byDay.get(k) || { drop: 0, hrs: 0, charges: 0 }; v.drop += s.drop; v.hrs += s.hrs; byDay.set(k, v); }
    for (const t of chargeEvents(rows)) { const k = dayKey(t); const v = byDay.get(k) || { drop: 0, hrs: 0, charges: 0 }; v.charges++; byDay.set(k, v); }
    const days = [...byDay.keys()].sort();
    const dayX = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d, 12).getTime(); };
    const dOpts = baseOpts({ position: "left", beginAtZero: true, ticks: { color: css("--muted"), callback: (v) => `${v}%/h` } });
    dOpts.scales.x.time.unit = state.rangeDays && state.rangeDays <= 7 ? "day" : timeUnit();
    dOpts.scales.x.time.tooltipFormat = "EEE, MMM d";
    dOpts.scales.y2 = { position: "right", beginAtZero: true, grid: { display: false }, border: { display: false }, ticks: { color: css("--faint"), precision: 0, font: { size: 11 } } };
    dOpts.plugins.legend = { display: true, position: "top", align: "end", labels: { color: css("--muted"), boxWidth: 10, boxHeight: 10, usePointStyle: true, font: { size: 12 } } };
    setChart("chart-drain", {
      type: "bar",
      data: { datasets: [
        { type: "bar", label: "Drain %/hr", data: days.filter((k) => byDay.get(k).hrs >= 0.5).map((k) => ({ x: dayX(k), y: Math.round(byDay.get(k).drop / byDay.get(k).hrs * 10) / 10 })), backgroundColor: soft(warn, 70), borderRadius: 4, maxBarThickness: 22, yAxisID: "y" },
        { type: "line", label: "Charges", data: days.map((k) => ({ x: dayX(k), y: byDay.get(k).charges })), borderColor: info, backgroundColor: info, pointRadius: days.length < 40 ? 3 : 0, borderWidth: 1.5, tension: 0.2, yAxisID: "y2" },
      ] },
      options: dOpts,
    }, days.length >= 1, "Needs readings while unplugged.");

    // Temperature
    const tp = rows.filter((r) => has(r, "temp_c"));
    setChart("chart-temp", {
      type: "line",
      data: { datasets: [
        { label: "Temp °C", data: tp.map((r) => ({ x: tms(r), y: r.temp_c })), borderColor: bad, backgroundColor: bad, segment: { borderColor: (c) => (c.p1.parsed.y >= 35 ? bad : warn) }, tension: 0.25, pointRadius: tp.length < 50 ? 2.5 : 0, pointBackgroundColor: (c) => (c.raw && c.raw.y >= 35 ? bad : warn), borderWidth: 2 },
      ] },
      options: baseOpts({ suggestedMin: 20, suggestedMax: 40, ticks: { color: css("--muted"), callback: (v) => `${v}°` } }),
    }, tp.length >= 1, "Temperature comes from the Mac collector.");
  }

  function render() {
    const all = state.readings;
    const rows = rangeRows();
    const latest = all[all.length - 1];
    const model = lastWith(all.filter((r) => r.model && r.model !== "iPhone"), "model") || lastWith(all, "model");
    const ios = lastWith(all, "ios");
    $('[data-testid="text-device"]').textContent = [model?.model || "iPhone", ios ? `iOS ${ios.ios}` : null].filter(Boolean).join(" · ");
    $('[data-testid="text-updated"]').textContent = latest ? `Last reading ${ago(tms(latest))} · ${all.length.toLocaleString()} readings · auto-refresh every 5 min` : "No readings yet";
    $("#demo-badge").hidden = !state.demo;
    $("#empty").hidden = all.length > 0;
    document.querySelectorAll("[data-ctx]").forEach((el) => (el.textContent = rangeLabel()));
    buildAlerts(all, rows);
    buildKpis(all, rows);
    buildSources(all);
    buildCharts(rows);
    buildTable(rows);
  }

  // ---------- flow ----------
  function show(view) {
    $("#loading").hidden = view !== "loading";
    $("#lock").hidden = view !== "lock";
    $("#app").hidden = view !== "app";
  }

  async function loadReal(passphrase, { quiet = false } = {}) {
    const obj = await fetchEncrypted();
    if (!obj) return { readings: [], updated: null };
    try {
      const data = await decrypt(obj, passphrase);
      return { readings: Array.isArray(data.readings) ? data.readings : [], updated: data.updated };
    } catch {
      const e = new Error("Wrong passphrase. Try again."); e.code = "bad-pass"; throw e;
    }
  }

  async function unlock(passphrase, remember) {
    $("#lock-error").textContent = "";
    $("#button-unlock").disabled = true;
    $("#button-unlock").textContent = "Unlocking…";
    try {
      const { readings } = await loadReal(passphrase);
      state.readings = readings; state.passphrase = passphrase; state.demo = false;
      if (remember) store.set(STORE_KEY, passphrase);
      show("app"); render(); startTimer();
    } catch (e) {
      if (e.code === "bad-pass") store.del(STORE_KEY);
      show("lock");
      $("#lock-error").textContent = e.message || "Could not load data.";
    } finally {
      $("#button-unlock").disabled = false;
      $("#button-unlock").textContent = "Unlock";
    }
  }

  async function refresh() {
    const btn = $("#button-refresh");
    btn.classList.add("spin");
    try {
      if (!state.demo && state.passphrase) {
        const { readings } = await loadReal(state.passphrase);
        state.readings = readings;
      }
      render();
    } catch { /* keep current data */ }
    finally { setTimeout(() => btn.classList.remove("spin"), 300); }
  }
  function startTimer() { clearInterval(state.timer); state.timer = setInterval(refresh, CONFIG.refreshMs); }

  function init() {
    $("#unlock-form").addEventListener("submit", (e) => {
      e.preventDefault();
      unlock($("#input-passphrase").value, $("#input-remember").checked);
    });
    $("#button-demo").addEventListener("click", () => {
      state.demo = true; state.readings = demoReadings(); state.rangeDays = 7;
      document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x.dataset.range === "7"));
      show("app"); render(); clearInterval(state.timer);
    });
    document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
      state.rangeDays = Number(b.dataset.range);
      document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
      render();
    }));
    $("#button-refresh").addEventListener("click", refresh);
    $("#button-theme").addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark"; store.set("iphone-health-theme", theme); applyTheme(); render();
    });
    $("#button-lock").addEventListener("click", () => {
      store.del(STORE_KEY); state.passphrase = null; state.readings = []; clearInterval(state.timer);
      Object.values(state.charts).forEach((c) => c.destroy()); state.charts = {};
      $("#input-passphrase").value = ""; show("lock");
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && state.passphrase) refresh(); });

    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.has("demo")) { $("#button-demo").click(); return; }
    const saved = hash.get("k") || store.get(STORE_KEY);
    if (saved) unlock(saved, false); else show("lock");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
