/* Playbook core: the market gate, position sizing, the setup rules, their backtest, the deflated Sharpe ratio,
   day-trade plans and the personal edge report. Pure functions, no DOM, tested in Node (tests_playbook.js). */
(function (root) {
  "use strict";
  // The web desk sets a global Engine; the phone app (React Native) and Node load it from the module next to this file.
  let EngineMod = null;
  const En = () => root.Engine || EngineMod || (EngineMod = require("./engine.js"));

  /* ---------- statistics ---------- */
  // Standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1.5e-7) and inverse (Acklam's algorithm).
  function normCdf(x) {
    const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
    return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
  }
  function normInv(p) {
    if (p <= 0) return -Infinity; if (p >= 1) return Infinity;
    const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
    const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
    const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    const lo = 0.02425;
    if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
    if (p > 1 - lo) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
    const q = p - 0.5, r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  function moments(xs) {
    const a = xs.filter(v => v != null && isFinite(v)), n = a.length;
    if (n < 2) return { n, mean: n ? a[0] : null, sd: null, sr: null, skew: 0, kurt: 3 };
    const m = a.reduce((s, x) => s + x, 0) / n;
    let m2 = 0, m3 = 0, m4 = 0; for (const x of a) { const d = x - m; m2 += d * d; m3 += d * d * d; m4 += d * d * d * d; }
    m2 /= n; m3 /= n; m4 /= n;
    const sd = Math.sqrt(m2 * n / (n - 1));
    return { n, mean: m, sd, sr: sd > 0 ? m / sd : null, skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : 0, kurt: m2 > 0 ? m4 / (m2 * m2) : 3 };
  }
  /* Deflated Sharpe ratio (Bailey and Lopez de Prado, 2014). sr is per trade, not annualized; n trades; skew and
     kurt (not excess) of the trade returns; trials = how many versions were tried; srVar = variance of the Sharpe
     ratios across those versions. Returns the probability that the true Sharpe is above zero after allowing for
     the best-of-many selection. With one trial it is the probabilistic Sharpe ratio. */
  function deflatedSharpe(o) {
    const { sr, n } = o; if (sr == null || !(n > 2)) return null;
    const N = Math.max(1, Math.round(o.trials || 1)), skew = o.skew || 0, kurt = o.kurt || 3, g = 0.5772156649;
    const sr0 = N > 1 && o.srVar > 0 ? Math.sqrt(o.srVar) * ((1 - g) * normInv(1 - 1 / N) + g * normInv(1 - 1 / (N * Math.E))) : 0;
    const den = 1 - skew * sr + (kurt - 1) / 4 * sr * sr;
    if (!(den > 0)) return null;
    return { dsr: normCdf((sr - sr0) * Math.sqrt(n - 1) / Math.sqrt(den)), sr0, trials: N };
  }
  const variance = a => { const v = a.filter(x => x != null && isFinite(x)); if (v.length < 2) return 0; const m = v.reduce((s, x) => s + x, 0) / v.length; return v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1); };

  /* ---------- the market gate ----------
     spy, vix: daily bars (closed). pct50: share of the chosen list above its 50-day average, or null.
     Five parts, each +1, 0 or -1. Go: score 2 or more, S&P above its 200-day and VIX at most 30.
     Stand aside: score -1 or lower, or VIX above 35. Otherwise half size. */
  function gate(spy, vix, pct50) {
    const E = En(), parts = [], c = spy.map(b => b.c), i = c.length - 1;
    const s200 = E.sma(c, 200)[i], above200 = s200 != null && c[i] > s200;
    parts.push({ id: "trend", label: "S&P 500 above its 200-day average", value: s200 == null ? "—" : (c[i] / s200 - 1), pts: s200 == null ? 0 : above200 ? 1 : -1, how: "Above = +1, below = −1. Trend-following studies found most large losses came below it (Faber, 2007; Moskowitz, Ooi and Pedersen, 2012)." });
    const reg = spy.length > 30 ? E.regime(spy).state : "Unknown";
    parts.push({ id: "regime", label: "S&P short-term regime", value: reg, pts: reg === "Green" ? 1 : reg === "Red" ? -1 : 0, how: "Green (above a rising 8 and 20-day) = +1, Red = −1." });
    parts.push({ id: "breadth", label: "Your list above its 50-day average", value: pct50, pts: pct50 == null ? 0 : pct50 > 0.6 ? 1 : pct50 < 0.4 ? -1 : 0, how: "Over 60% = +1, under 40% = −1. Most stocks rising makes a long setup easier." });
    const vc = vix.map(b => b.c), vNow = vc.length ? vc[vc.length - 1] : null, v20 = vc.length >= 20 ? E.sma(vc, 20)[vc.length - 1] : null;
    parts.push({ id: "vix", label: "VIX against its 20-day average", value: vNow, v20, pts: vNow == null || v20 == null ? 0 : vNow < v20 && vNow < 20 ? 1 : vNow > v20 && vNow > 25 ? -1 : 0, how: "Under its average and under 20 = +1; over its average and over 25 = −1." });
    parts.push({ id: "stress", label: "VIX above 30", value: vNow, pts: vNow != null && vNow > 30 ? -1 : 0, how: "Above 30 = −1. Stress days have wide ranges and gaps through stops." });
    const score = parts.reduce((s, p) => s + p.pts, 0);
    let verdict = "half";
    if (score <= -1 || (vNow != null && vNow > 35)) verdict = "aside";
    else if (score >= 2 && above200 && (vNow == null || vNow <= 30)) verdict = "go";
    const mult = verdict === "go" ? 1 : verdict === "half" ? 0.5 : 0;
    // Volatility scaling (Moreira and Muir, 2017): when the VIX is above its one-year median, size down in proportion, to half at most.
    const yr = vc.slice(-252).slice().sort((a, b) => a - b), med = yr.length ? yr[yr.length >> 1] : null;
    const volScale = vNow != null && med != null && vNow > med ? Math.max(0.5, med / vNow) : 1;
    return { parts, score, verdict, mult, volScale, sizeMult: mult * volScale, vix: vNow, vixMedian: med, above200 };
  }

  /* ---------- position size ----------
     Risk riskPct of the account times the gate's multiplier between entry and stop; no position above capPct of the account. */
  function sizePlan(o) {
    const per = Math.abs(o.entry - o.stop), side = o.stop < o.entry ? 1 : -1;
    if (!(o.account > 0) || !(per > 0) || !(o.entry > 0)) return { shares: 0, why: "Entry and stop must differ and the account must be above zero." };
    const budget = o.account * o.riskPct * (o.mult == null ? 1 : o.mult);
    const byRisk = Math.floor(budget / per), byCap = Math.floor(o.account * (o.capPct || 1) / o.entry);
    const shares = Math.max(0, Math.min(byRisk, byCap));
    return { shares, side, perShare: per, riskDollars: shares * per, budget, value: shares * o.entry, pctOfAccount: shares * o.entry / o.account,
      limitedBy: shares === 0 ? (budget <= 0 ? "gate" : "price") : byCap < byRisk ? "cap" : "risk",
      t1: o.entry + side * per, t2: o.entry + side * 2 * per, t3: o.entry + side * 3 * per, stopPct: per / o.entry };
  }

  /* ---------- Hodrick-Prescott filter (Kakushadze and Serur, 2018, section 8.1) ----------
     The trend tau minimises sum (y - tau)^2 + lambda * sum (second difference of tau)^2, which is the linear system
     (I + lambda K) tau = y with K = D'D, D the second-difference matrix. The matrix is symmetric, positive definite and
     pentadiagonal, so a banded Cholesky factor (bandwidth 2) solves it in O(n). The factor depends only on n and lambda,
     so it is built once per window and reused. The filter is two-sided: run over a whole history it uses the future.
     Here it is one-sided: for every day it is run on the trailing window only and only its last point is kept. */
  const hpCache = new Map();
  function hpFactor(n, lam) {
    const key = n + ":" + lam; if (hpCache.has(key)) return hpCache.get(key);
    const kd0 = i => (i === 0 || i === n - 1) ? 1 : (i === 1 || i === n - 2) ? 5 : 6, kd1 = i => (i === 0 || i === n - 2) ? -2 : -4;   // K's diagonals (n >= 4)
    const l0 = new Float64Array(n), l1 = new Float64Array(n), l2 = new Float64Array(n);   // L[i][i], L[i][i-1], L[i][i-2]
    for (let i = 0; i < n; i++) {
      l2[i] = i >= 2 ? lam / l0[i - 2] : 0;
      l1[i] = i >= 1 ? (lam * kd1(i - 1) - (i >= 2 ? l2[i] * l1[i - 1] : 0)) / l0[i - 1] : 0;
      l0[i] = Math.sqrt(1 + lam * kd0(i) - l1[i] * l1[i] - l2[i] * l2[i]);
    }
    const f = { n, l0, l1, l2 }; hpCache.set(key, f); return f;
  }
  // Full trend over y (for tests and charts).
  function hpTrend(y, lam) {
    const n = y.length; if (n < 4 || !(lam > 0)) return Array.from(y);
    const { l0, l1, l2 } = hpFactor(n, lam), z = new Float64Array(n), x = new Float64Array(n);
    for (let i = 0; i < n; i++) z[i] = (y[i] - (i >= 1 ? l1[i] * z[i - 1] : 0) - (i >= 2 ? l2[i] * z[i - 2] : 0)) / l0[i];
    for (let i = n - 1; i >= 0; i--) x[i] = (z[i] - (i + 1 < n ? l1[i + 1] * x[i + 1] : 0) - (i + 2 < n ? l2[i + 2] * x[i + 2] : 0)) / l0[i];
    return Array.from(x);
  }
  // Last point of the trend only: the forward pass gives it directly (back substitution starts at the end).
  function hpLast(y, from, n, f) {
    let z1 = 0, z2 = 0, z = 0;
    for (let i = 0; i < n; i++) { z = (y[from + i] - (i >= 1 ? f.l1[i] * z1 : 0) - (i >= 2 ? f.l2[i] * z2 : 0)) / f.l0[i]; z2 = z1; z1 = z; }
    return z / f.l0[n - 1];
  }
  const HP = { window: 252, lambda: 100 * 252 * 252, fast: 10, slow: 50 };   // lambda = 100 x (observations a year)^2, the book's rule
  /* One-sided HP trend for every bar (null until a full window), and its fast and slow moving averages. */
  function hpSeries(c) {
    const n = c.length, W = HP.window, T = new Array(n).fill(null), fa = new Array(n).fill(null), sl = new Array(n).fill(null);
    if (n < W) return { T, fast: fa, slow: sl };
    const f = hpFactor(W, HP.lambda);
    for (let i = W - 1; i < n; i++) T[i] = hpLast(c, i - W + 1, W, f);
    const ma = (k, len) => { if (k < W - 1 + len - 1) return null; let s0 = 0; for (let j = k - len + 1; j <= k; j++) s0 += T[j]; return s0 / len; };
    for (let i = W - 1; i < n; i++) { fa[i] = ma(i, HP.fast); sl[i] = ma(i, HP.slow); }
    return { T, fast: fa, slow: sl };
  }

  /* ---------- swing setups on daily bars ---------- */
  function prep(b) {
    const E = En(), c = b.map(x => x.c), v = b.map(x => x.v);
    const hi252 = new Array(b.length).fill(null), hi20 = new Array(b.length).fill(null), lo5 = new Array(b.length).fill(null);
    for (let i = 0; i < b.length; i++) {
      if (i >= 251) { let m = -Infinity; for (let k = i - 251; k <= i; k++) m = Math.max(m, b[k].h); hi252[i] = m; }
      if (i >= 19) { let m = -Infinity; for (let k = i - 19; k <= i; k++) m = Math.max(m, b[k].h); hi20[i] = m; }
      if (i >= 4) { let m = Infinity; for (let k = i - 4; k <= i; k++) m = Math.min(m, b[k].l); lo5[i] = m; }
    }
    const hp = hpSeries(c);
    return { e9: E.ema(c, 9), e21: E.ema(c, 21), e50: E.ema(c, 50), rsi14: E.rsi(c, 14), mh: E.macd(c).hist, rsr: null, s20: E.sma(c, 20), s50: E.sma(c, 50), s200: E.sma(c, 200), rsi2: E.rsi(c, 2), atr: E.atr(b, 14), v50: E.sma(v, 50), v20: E.sma(v, 20), dv20: E.sma(b.map(x => x.c * x.v), 20), hi252, hi20, lo5, hpT: hp.T, hpF: hp.fast, hpS: hp.slow };
  }
  const SETUPS = [
    { id: "pullback", label: "Pullback in an uptrend", short: "Pullback", cite: "Short-term reversal (Jegadeesh, 1990; Lehmann, 1990) inside a trend (Moskowitz, Ooi and Pedersen, 2012)",
      rule: "Above a rising 200-day with the 50-day over the 200-day; RSI(2) under 10 or three lower closes; still within 5% of the 50-day. Buy above the day's high; stop under the 5-day low." },
    { id: "high52", label: "Near its 52-week high", short: "52-week high", cite: "George and Hwang (2004)",
      rule: "Uptrend as above and the close within 5% of the 52-week high. Buy above the high; stop 2 ATR under the entry." },
    { id: "gap", label: "Gap on heavy volume that held", short: "Gap held", cite: "Post-earnings drift (Bernard and Thomas, 1989) and news gaps",
      rule: "In the last 10 sessions, an opening gap of 4% or more on twice the 50-day volume; no close since under that day's low and the price still over the pre-gap close. Buy above the day's high; stop under the gap day's low. Often an earnings day." },
    { id: "volume", label: "Volume shock on an up day", short: "Volume shock", cite: "Gervais, Kaniel and Mingelgrin (2001)",
      rule: "Volume at least twice the 50-day average, an up close, closing in the upper half of the day's range. Buy above the high; stop under the low." },
    { id: "base", label: "Base breakout after a decline", short: "Base breakout", cite: "Accumulation and breakout (Wyckoff; Weinstein, 1988); measured-move target; tested here, not assumed",
      rule: "The stock fell at least 30% (the base's low against the highest price in the year before the base), then spent 30 sessions inside a range no wider than 25%; today is the first close above the top of that range, on at least 1.5 times the 50-day volume. Buy above the day's high; stop under the base low; target the base top plus the base height." },
    { id: "rbr", label: "Rally-base-rally retest", short: "Base retest", cite: "Demand-zone retest (practitioner); a pullback entry after a confirmed breakout, tested here",
      rule: "Within the last 5 to 30 sessions, a 15-session base no wider than 15% broke out on at least 1.5 times the 50-day volume and then rallied at least one base height; today the price has come back to the top of that base (low within 1% of it) without any close below the base, on light volume (last 3 sessions under 0.8 times the 50-day average). Buy above the day's high; stop under the base low; target the rally's high." },
    { id: "pead", label: "Earnings surprise drift", short: "Earnings drift", cite: "Post-earnings announcement drift (Bernard and Thomas, 1989; Chan, Jegadeesh and Lakonishok, 1996)", noTarget: true, hold: 40,
      rule: "Reported earnings per share beat the estimate by 5% or more and the stock rose 2% or more on the reaction day on at least 1.5 times the 50-day volume; 1 to 5 sessions later, no close under the reaction day's low and the price still over the pre-report close. Buy above the day's high; stop under the reaction day's low; no target: exit after 40 sessions or at the stop." },
    { id: "fvg", label: "Fair value gap retest", short: "FVG retest", cite: "Practitioner pattern (ICT, 'fair value gap'); no published evidence, tested here",
      rule: "A bullish fair value gap in the last 20 sessions: a day whose low is above the high two days earlier, the gap at least 1 ATR wide, closing above the 50-day average. Today is the first day back into the gap (low at or under its top) and the close held above its bottom. Buy above today's high; stop under the gap's bottom; target 2R; 10-day time exit." },
    { id: "ema21", label: "Pullback to the 21-day EMA", short: "21 EMA pullback", cite: "Practitioner pattern; tested here against the 9- and 50-day versions (the 21-day did best, and only slightly)",
      rule: "EMA 9 above EMA 21 above EMA 50 and the close above the 50-day average; today's low touches the 21-day EMA and the close holds above it. Buy above today's high; stop a quarter ATR under the lower of the low and the EMA; target 2R; 10-day time exit." },
    { id: "mom", label: "Momentum buildup", short: "Momentum buildup", noTarget: true, hold: 20, cite: "Momentum (Jegadeesh and Titman, 1993) timed by a MACD turn; tested here: +0.29R over 20 days on 86 stocks, 2023 to 2026, t 1.9 after trying about 15 versions, so not proven",
      rule: "A leader (RS rank 70 or higher on the list) whose momentum is turning up: the MACD histogram rose three days running and crossed above zero within the last five sessions; RSI(14) between 55 and 70, up from 40 to 60 five sessions ago; the close above a rising 21-day EMA. Buy above today's high; stop a quarter ATR under the 21-day EMA; no target: exit after 20 sessions or at the stop." },
    { id: "hp", label: "HP-filter trend turn", short: "HP trend", cite: "Kakushadze and Serur (2018), section 8.1; Hodrick and Prescott (1997)", trend: true, maxHold: 60,
      rule: "The Hodrick-Prescott trend of the closes, recomputed each day on the past 252 sessions only (lambda 6,350,400), has its 10-day average cross above its 50-day average. Buy above the high; stop 2 ATR under the entry; no target: exit at the next open after the averages cross back down, or after 60 sessions." },
  ];
  // Stops are kept between 0.75 and 2.5 ATR from the entry, so a tiny or huge range cannot make the size absurd.
  function clampStop(entry, stop, a) { const d = Math.min(Math.max(entry - stop, 0.75 * a), 2.5 * a); return entry - d; }
  /* liq: {minPrice, minDollarVol} — a setup needs the close at or above minPrice and a 20-day average dollar volume
     at or above minDollarVol on the signal day, so thin names are skipped in the scanner and the backtest alike. */
  function liquid(b, x, i, liq) { if (!liq) return true; return b[i].c >= (liq.minPrice || 0) && (x.dv20[i] == null ? false : x.dv20[i] >= (liq.minDollarVol || 0)); }
  function setupsAt(b, x, i, liq) {
    const out = []; if (i < 252 || i >= b.length) return out;
    const c = b[i].c, a = x.atr[i]; if (!a || !(a > 0)) return out;
    if (!liquid(b, x, i, liq)) return out;
    const trend = x.s200[i] != null && x.s200[i - 20] != null && c > x.s200[i] && x.s50[i] > x.s200[i] && x.s200[i] >= x.s200[i - 20];
    const mk = (id, entry, stop, target) => {
      const s = SETUPS.find(z => z.id === id); stop = clampStop(entry, stop, a); const risk = entry - stop;
      if (s.trend || s.noTarget) { out.push({ id, label: s.label, entry, stop, target: Infinity, risk, rr: null, trend: !!s.trend, maxHold: s.maxHold, hold: s.hold }); return; }   // trend setups ride until the trend turns; drift setups until their time limit
      if (!(target > entry + 0.5 * risk)) target = entry + 2 * risk; out.push({ id, label: s.label, entry, stop, target, risk, rr: (target - entry) / risk });
    };
    if (trend && ((x.rsi2[i] != null && x.rsi2[i] < 10) || (c < b[i - 1].c && b[i - 1].c < b[i - 2].c && b[i - 2].c < b[i - 3].c)) && c > x.s50[i] * 0.95) {
      const entry = b[i].h + 0.01; mk("pullback", entry, x.lo5[i] - 0.01, x.hi20[i]);
    }
    if (trend && x.hi252[i] != null && c >= 0.95 * x.hi252[i]) { const entry = Math.max(x.hi252[i], b[i].h) + 0.01; mk("high52", entry, entry - 2 * a, null); }
    for (let j = i; j >= Math.max(1, i - 9); j--) {
      if (x.v50[j - 1] == null || !(b[j].o >= 1.04 * b[j - 1].c) || !(b[j].v >= 2 * x.v50[j - 1])) continue;
      let held = c > b[j - 1].c; for (let k = j; k <= i && held; k++) if (b[k].c < b[j].l) held = false;
      if (held) { const entry = b[i].h + 0.01; mk("gap", entry, b[j].l - 0.01, null); }
      break;   // only the most recent qualifying gap counts
    }
    if (x.v50[i - 1] != null && b[i].v >= 2 * x.v50[i - 1] && c > b[i - 1].c && b[i].h > b[i].l && (c - b[i].l) >= 0.5 * (b[i].h - b[i].l)) { const entry = b[i].h + 0.01; mk("volume", entry, b[i].l - 0.01, null); }
    // rally-base-rally retest: breakout from a tight base, a rally away, then a quiet pullback to the top of the base
    if (i >= 60 && x.v50[i] != null) {
      for (let j = i - 5; j >= Math.max(16, i - 30); j--) {
        if (x.v50[j - 1] == null) continue;
        let bh = -Infinity, bl = Infinity; for (let k = j - 15; k <= j - 1; k++) { bh = Math.max(bh, b[k].h); bl = Math.min(bl, b[k].l); }
        if (!(bl > 0) || (bh - bl) / bl > 0.15 || !(b[j].c > bh && b[j - 1].c <= bh && b[j].v >= 1.5 * x.v50[j - 1])) continue;
        let peak = -Infinity, broke = false; for (let k = j; k < i; k++) { peak = Math.max(peak, b[k].h); if (b[k].c < bl) broke = true; }
        const quiet = (b[i].v + b[i - 1].v + b[i - 2].v) / 3 <= 0.8 * x.v50[i];
        if (!broke && peak >= bh + (bh - bl) && b[i].l <= bh * 1.01 && c >= bl && quiet) { const entry = b[i].h + 0.01; mk("rbr", entry, bl - 0.01, peak); }
        break;   // only the most recent breakout counts
      }
    }
    // base breakout: a decline, a 30-session rectangle, and the first close above it on heavy volume
    if (i >= 282 && x.v50[i - 1] != null) {
      let H = -Infinity, bh = -Infinity, bl = Infinity;
      for (let k = i - 282; k <= i - 31; k++) H = Math.max(H, b[k].h);
      for (let k = i - 30; k <= i - 1; k++) { bh = Math.max(bh, b[k].h); bl = Math.min(bl, b[k].l); }
      if (bl > 0 && bl <= 0.7 * H && (bh - bl) / bl <= 0.25 && c > bh && b[i - 1].c <= bh && b[i].v >= 1.5 * x.v50[i - 1]) { const entry = b[i].h + 0.01; mk("base", entry, bl - 0.01, bh + (bh - bl)); }
    }
    // fair value gap retest: the most recent qualifying bullish gap in the last 20 sessions, first touched today and held
    for (let f = i - 1; f >= Math.max(2, i - 20); f--) {
      const top = b[f].l, bot = b[f - 2].h, af = x.atr[f];
      if (!(top > bot) || !(af > 0) || top - bot < af || !(x.s50[f] != null && b[f].c > x.s50[f])) continue;
      let first = true; for (let k = f + 1; k < i; k++) if (b[k].l <= top) { first = false; break; }
      if (first && b[i].l <= top && c >= bot) { const entry = b[i].h + 0.01; mk("fvg", entry, bot - 0.01, null); }
      break;   // only the most recent qualifying gap counts
    }
    // earnings surprise drift: needs x.earn from earnEvents (reported EPS against the estimate, mapped to the reaction day)
    if (x.earn && x.earn.length) {
      for (const ev of x.earn) {
        const r = ev.i, since = i - r; if (since < 1 || since > 5 || r < 1 || x.v50[r - 1] == null) continue;
        if (!(ev.surprise >= 0.05 && b[r].c / b[r - 1].c - 1 >= 0.02 && b[r].v >= 1.5 * x.v50[r - 1])) continue;
        let held = c > b[r - 1].c; for (let k = r + 1; k <= i && held; k++) if (b[k].c < b[r].l) held = false;
        if (held) { const entry = b[i].h + 0.01; mk("pead", entry, b[r].l - 0.01, null); }
        break;
      }
    }
    // pullback to the 21-day EMA inside a stacked uptrend
    if (x.e21 && x.e9[i] != null && x.e50[i] != null && x.s50[i] != null && x.e9[i] > x.e21[i] && x.e21[i] > x.e50[i] && c > x.s50[i] && b[i].l <= x.e21[i] && c > x.e21[i]) {
      const entry = b[i].h + 0.01; mk("ema21", entry, Math.min(b[i].l, x.e21[i]) - 0.25 * a, null);
    }
    // momentum buildup: a list leader whose MACD histogram is turning up through zero with RSI rising into 55-70
    if (x.rsr && x.rsr[i] >= 70 && x.mh && x.mh[i - 5] != null && x.rsi14[i - 5] != null && x.e21[i - 3] != null) {
      const h = x.mh, r = x.rsi14; let crossed = false; for (let k = i - 4; k <= i; k++) if (h[k] > 0 && h[k - 1] <= 0) crossed = true;
      if (h[i] > 0 && crossed && h[i] > h[i - 1] && h[i - 1] > h[i - 2] && h[i - 2] > h[i - 3] && r[i] >= 55 && r[i] <= 70 && r[i] > r[i - 5] && r[i - 5] >= 40 && r[i - 5] <= 60 && c > x.e21[i] && x.e21[i] > x.e21[i - 3]) {
        const entry = b[i].h + 0.01; mk("mom", entry, x.e21[i] - 0.25 * a, null);
      }
    }
    if (x.hpF && x.hpF[i] != null && x.hpF[i - 1] != null && x.hpF[i] > x.hpS[i] && x.hpF[i - 1] <= x.hpS[i - 1]) { const entry = b[i].h + 0.01; mk("hp", entry, entry - 2 * a, null); }
    return out;
  }

  /* Backtest of exactly the rules above. A setup on day i's close places a buy-stop for day i+1 only. Inside each
     daily bar the price is assumed to travel open, low, high, close on an up day and open, high, low, close on a
     down day (a common convention; the true order is unknown). The buy-stop fills at the entry, or at the open when
     the open gaps above it. Exit: the stop (at the open when it gaps through), the target, or the close after `hold`
     bars. Costs: cost per side. One open trade per setup per name. Returns trades in R and in percent. */
  const pathOf = bar => bar.c >= bar.o ? [bar.o, bar.l, bar.h, bar.c] : [bar.o, bar.h, bar.l, bar.c];
  function simulate(b, x, o) {
    o = Object.assign({ hold: 10, cost: 0.0005, from: 252 }, o || {});
    const trades = [], next = {};
    for (let i = o.from; i < b.length - 1; i++) {
      for (const s of (o.setupsFn || setupsAt)(b, x, i, o.liq)) {
        if ((next[s.id] || 0) > i) continue;
        const k = i + 1; if (!(b[k].h >= s.entry)) continue;
        let filled = false, fill = null, exit = null, why = "", j = k;
        for (; j < b.length; j++) {
          const pts = pathOf(b[j]);
          for (let p = 0; p < pts.length && exit == null; p++) {
            const q = pts[p], a = p ? pts[p - 1] : null;
            if (!filled) {
              if (p === 0) { if (q >= s.entry) { filled = true; fill = q; } continue; }
              if (!(a < s.entry && q >= s.entry)) continue;
              filled = true; fill = s.entry;
              if (q >= s.target) { exit = s.target; why = "Target"; }
              continue;
            }
            if (p === 0) { if (q <= s.stop) { exit = q; why = "Stop"; } else if (q >= s.target) { exit = q; why = "Target"; } continue; }
            if (q <= s.stop && a > s.stop) { exit = s.stop; why = "Stop"; }
            else if (q >= s.target && a < s.target) { exit = s.target; why = "Target"; }
          }
          if (exit != null || !filled) break;
          // a trend setup leaves at the next open once its averages cross back down (known at this close)
          if (s.trend && x.hpF[j] != null && x.hpS[j] != null && x.hpF[j] < x.hpS[j] && j + 1 < b.length) { j = j + 1; exit = b[j].o; why = "Trend turned"; break; }
          if (j - k + 1 >= (s.trend ? s.maxHold : s.hold || o.hold)) { exit = b[j].c; why = "Time"; break; }
        }
        if (!filled) continue;
        const risk = fill - s.stop; if (!(risk > 0)) continue;
        let open = false; if (exit == null) { j = b.length - 1; exit = b[j].c; why = "Open"; open = true; }
        const R = (exit - fill) / risk - (2 * o.cost * fill) / risk;
        const volUp = x.v20 && x.v20[i] != null && x.v20[i - 20] != null ? x.v20[i] > x.v20[i - 20] : null;   // 20-day average volume higher than 20 sessions earlier
        trades.push({ id: s.id, d: b[k].d, t: b[k].t, fill, stop: s.stop, target: s.target, exit, R, volUp, ret: exit / fill - 1 - 2 * o.cost, bars: j - k + 1, why, open });
        next[s.id] = j + 1;
      }
    }
    return trades;
  }
  function rSummary(trades) {
    const R = trades.map(t => t.R), m = moments(R), w = R.filter(r => r > 0), l = R.filter(r => r <= 0);
    const sw = w.reduce((s, r) => s + r, 0), sl = l.reduce((s, r) => s + r, 0);
    return { n: R.length, win: R.length ? w.length / R.length : null, expR: m.mean, pf: sl < 0 ? sw / -sl : (sw > 0 ? Infinity : null), sr: m.sr, skew: m.skew, kurt: m.kurt,
      t: m.sr != null ? m.sr * Math.sqrt(R.length) : null, avgBars: trades.length ? trades.reduce((s, t) => s + t.bars, 0) / trades.length : null };
  }
  /* sets: [{sym, bars}]. Splits by entry date at `split` (first 70% of the period by default) and deflates each
     setup's Sharpe for every version tried: trials and priorSrs carry earlier runs with other settings. */
  function evidence(sets, o) {
    o = Object.assign({ hold: 10, cost: 0.0005, trainShare: 0.7, trials: 0, priorSrs: [] }, o || {});
    let t0 = Infinity, t1 = -Infinity; sets.forEach(s => { if (s.bars.length) { t0 = Math.min(t0, s.bars[0].t); t1 = Math.max(t1, s.bars[s.bars.length - 1].t); } });
    const split = isFinite(t0) ? new Date(t0 + (t1 - t0) * o.trainShare).toISOString().slice(0, 10) : null;
    const all = []; const bySym = {};
    sets.forEach(s => { if (!s.x) s.x = prep(s.bars); }); if (sets.some(s => !s.x.rsr)) rsRankSeries(sets);
    for (const s of sets) { if (s.bars.length < 270) continue; const tr = simulate(s.bars, s.x || prep(s.bars), o); tr.forEach(t => { t.sym = s.sym; all.push(t); }); bySym[s.sym] = tr; }
    const rows = SETUPS.map(s => { const tr = all.filter(t => t.id === s.id); return Object.assign({ id: s.id, label: s.label, cite: s.cite }, rSummary(tr), { train: rSummary(tr.filter(t => t.d < split)), test: rSummary(tr.filter(t => t.d >= split)), volUp: rSummary(tr.filter(t => t.volUp === true)), volDown: rSummary(tr.filter(t => t.volUp === false)) }); });
    const srs = rows.map(r => r.sr).filter(v => v != null).concat(o.priorSrs || []);
    const trials = Math.max(rows.length, o.trials || 0), srVar = variance(srs);
    rows.forEach(r => { r.deflated = deflatedSharpe({ sr: r.sr, n: r.n, skew: r.skew, kurt: r.kurt, trials, srVar }); r.verdict = verdictOf(r); });
    return { rows, split, trials, srVar, trades: all, bySym, names: Object.keys(bySym).length };
  }
  function verdictOf(r) {
    if (r.n < 30) return { key: "thin", text: "Too few trades to judge" };
    const d = r.deflated ? r.deflated.dsr : 0;
    if (r.expR > 0 && r.test.n >= 10 && r.test.expR > 0 && d >= 0.95) return { key: "holds", text: "Held up, including on later data" };
    if (r.expR > 0 && r.test.expR > 0) return { key: "maybe", text: "Positive, but could be luck" };
    return { key: "no", text: "Did not pay on this list" };
  }

  /* ---------- day-trade plans ---------- */
  // Approximate share of a US session's volume done by each minute after the open (a U shape: heavy at both ends).
  const VOL_CURVE = [[0, 0], [5, 0.05], [30, 0.17], [60, 0.27], [90, 0.35], [120, 0.42], [150, 0.48], [180, 0.53], [210, 0.58], [240, 0.63], [270, 0.68], [300, 0.74], [330, 0.80], [360, 0.88], [390, 1]];
  function volShare(minAfterOpen) {
    const m = Math.max(0, Math.min(390, minAfterOpen));
    for (let k = 1; k < VOL_CURVE.length; k++) { const [m1, s1] = VOL_CURVE[k], [m0, s0] = VOL_CURVE[k - 1]; if (m <= m1) return s0 + (s1 - s0) * (m - m0) / (m1 - m0); }
    return 1;
  }
  // Projected relative volume: today's volume so far, scaled up to a full day by the volume curve, over the average.
  function projRvol(volToday, avgVol, nyMin) { if (!(avgVol > 0) || volToday == null) return null; const sh = volShare(nyMin - 570); return sh > 0.02 ? volToday / sh / avgVol : null; }
  /* 5-minute opening-range breakout (Zarattini, Barbon and Aziz, 2024; the desk's lab version): the first bar's
     direction sets the side; enter beyond its far end; stop at its other end; exit at the stop or the close. */
  function orbPlan(bars5, nyMinNow) {
    const E = En(), d = bars5.map(b => Object.assign({ m: E.ny(b.t).min }, b)).sort((a, b) => a.t - b.t);
    const f = d.find(b => b.m === 570);
    if (!f) return { state: nyMinNow < 575 ? "forming" : "nodata" };
    if (nyMinNow < 575) return { state: "forming" };
    const dir = f.c > f.o ? 1 : f.c < f.o ? -1 : 0;
    if (!dir) return { state: "flat", first: f };
    const entry = dir > 0 ? f.h + 0.01 : f.l - 0.01, stop = dir > 0 ? f.l - 0.01 : f.h + 0.01;
    let state = "waiting", hitAt = null;
    for (const b of d) { if (b.m <= 570) continue; if (!hitAt && (dir > 0 ? b.h >= entry : b.l <= entry)) { hitAt = b.m; state = "triggered"; } if (hitAt && (dir > 0 ? b.l <= stop : b.h >= stop)) { state = "stopped"; break; } }
    return { state, dir, entry, stop, first: f, last: d[d.length - 1].c };
  }
  /* Intraday momentum (Gao, Han, Li and Zhou, 2018): the return from yesterday's close to 10:00 sets the side for 15:30 to the close. */
  function halfHour(bars5, prevClose, nyMinNow) {
    const E = En(), b10 = bars5.find(b => E.ny(b.t).min === 595);
    if (nyMinNow < 600 || !b10 || !(prevClose > 0)) return { state: "forming" };
    const r = b10.c / prevClose - 1;
    return { state: nyMinNow < 930 ? "waiting" : nyMinNow < 960 ? "window" : "done", dir: Math.sign(r), r };
  }

  /* ---------- your edge ----------
     trips: from Analytics.roundTrips, each optionally annotated with entryMin (NY minute), gate ("go"|"half"|"aside"),
     setups (ids true on the close before entry). Groups compare like with like; lessons need 5 trades a side. */
  function edgeReport(trips) {
    const E = En(), T = trips.slice().sort((a, b) => a.entryT - b.entryT);
    const st = g => { if (!g.length) return null; const w = g.filter(t => t.pnl > 0), l = g.filter(t => t.pnl <= 0), gw = w.reduce((s, t) => s + t.pnl, 0), gl = l.reduce((s, t) => s + t.pnl, 0);
      return { n: g.length, win: w.length / g.length, pnl: gw + gl, exp: (gw + gl) / g.length, avgRet: g.reduce((s, t) => s + t.ret, 0) / g.length, pf: gl < 0 ? gw / -gl : (gw > 0 ? Infinity : null), avgWin: w.length ? gw / w.length : null, avgLoss: l.length ? gl / l.length : null }; };
    // order by exit for the running result, losing streaks and the drawdown
    const byExit = T.slice().sort((a, b) => a.exitT - b.exitT); let cum = 0, peak = 0, dd = 0, streak = 0, worst = 0; const curve = [];
    for (const t of byExit) { cum += t.pnl; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); streak = t.pnl <= 0 ? streak + 1 : 0; worst = Math.max(worst, streak); curve.push({ d: E.ny(t.exitT).date, v: cum }); }
    // what came just before each entry: the last trade closed before it
    T.forEach(t => { const prev = byExit.filter(p => p.exitT < t.entryT).pop(); t.afterLoss = prev ? prev.pnl <= 0 : null; t.entryDay = t.entryDay || E.ny(t.entryT).date; t.sameDay = E.ny(t.exitT).date === t.entryDay; });
    const perDay = {}; T.forEach(t => { perDay[t.entryDay] = (perDay[t.entryDay] || 0) + 1; });
    const sizes = T.map(t => t.entryPx * t.qty).sort((a, b) => a - b), bigCut = sizes[Math.floor(sizes.length * 2 / 3)] || Infinity;
    const groups = [
      ["How long you held", [["Same day", t => t.sameDay], ["1 to 5 days", t => !t.sameDay && t.holdDays <= 5], ["6 to 20 days", t => t.holdDays > 5 && t.holdDays <= 20], ["Over 20 days", t => t.holdDays > 20]]],
      ["When you bought", [["Extended hours", t => t.entryExt], ["9:30 to 10:00", t => !t.entryExt && t.entryMin < 600], ["10:00 to 11:00", t => !t.entryExt && t.entryMin >= 600 && t.entryMin < 660], ["11:00 to 14:00", t => !t.entryExt && t.entryMin >= 660 && t.entryMin < 840], ["14:00 to 16:00", t => !t.entryExt && t.entryMin >= 840]]],
      ["The market gate when you bought", [["Go", t => t.gate === "go"], ["Half size", t => t.gate === "half"], ["Stand aside", t => t.gate === "aside"]]],
      ["Setup on the close before you bought", SETUPS.map(s => [s.label, t => !!(t.setups && t.setups.includes(s.id))]).concat([["None of the four", t => Array.isArray(t.setups) && !t.setups.length]])],
      ["Your state of mind", [["Right after a loss", t => t.afterLoss === true], ["Right after a win", t => t.afterLoss === false]]],
      ["How busy you were", [["Days with 4 or more buys", t => perDay[t.entryDay] >= 4], ["Days with 1 to 3 buys", t => perDay[t.entryDay] < 4]]],
      ["How big the position was", [["Your largest third", t => t.entryPx * t.qty >= bigCut], ["The rest", t => t.entryPx * t.qty < bigCut]]],
      ["Planning", [["With a saved plan", t => !!t.plan], ["Without a plan", t => t.plan === null]]],
    ].concat(T.some(t => t.broker === "wb") ? [["Broker", [["Robinhood", t => t.broker !== "wb"], ["Webull", t => t.broker === "wb"]]]] : []).map(([title, defs]) => ({ title, rows: defs.map(([label, f]) => ({ label, s: st(T.filter(f)) })) }));
    const all = st(T), lessons = [], money = v => (v < 0 ? "−$" : "$") + Math.abs(v).toFixed(0);
    const cmp = (gTitle, a, b, say) => { const g = groups.find(x => x.title === gTitle); const A = g.rows.find(r => r.label === a).s, B = g.rows.find(r => r.label === b).s; if (A && B && A.n >= 5 && B.n >= 5 && Math.abs(A.exp - B.exp) > Math.max(5, Math.abs(all.exp) * 0.25)) lessons.push({ w: Math.abs(A.exp - B.exp) * Math.min(A.n, B.n), text: say(A, B) }); };
    cmp("Your state of mind", "Right after a loss", "Right after a win", (A, B) => A.exp < B.exp ? `Trades right after a loss made ${money(A.exp)} each, against ${money(B.exp)} after a win. Consider a pause after a loss.` : `You traded better right after a loss (${money(A.exp)} each) than after a win (${money(B.exp)}). Watch for overconfidence after wins.`);
    cmp("How busy you were", "Days with 4 or more buys", "Days with 1 to 3 buys", (A, B) => A.exp < B.exp ? `On busy days (4 or more buys) each trade made ${money(A.exp)}, against ${money(B.exp)} on quieter days. More trades did not mean more profit (Barber and Odean, 2000).` : `Your busy days did better (${money(A.exp)} a trade) than quiet ones (${money(B.exp)}).`);
    cmp("The market gate when you bought", "Go", "Half size", (A, B) => `Buys on Go days made ${money(A.exp)} each; on Half-size days ${money(B.exp)}.`);
    cmp("The market gate when you bought", "Go", "Stand aside", (A, B) => `Buys on Go days made ${money(A.exp)} each; on Stand-aside days ${money(B.exp)}.`);
    cmp("How long you held", "Same day", "1 to 5 days", (A, B) => `Same-day trades made ${money(A.exp)} each; 1 to 5 day swings ${money(B.exp)}.`);
    cmp("How big the position was", "Your largest third", "The rest", (A, B) => A.exp < B.exp ? `Your biggest positions did worse per dollar of result (${money(A.exp)} a trade against ${money(B.exp)}). Size is best set by the stop, not by conviction.` : `Your biggest positions made ${money(A.exp)} a trade, the rest ${money(B.exp)}.`);
    if (groups.some(g => g.title === "Broker")) cmp("Broker", "Robinhood", "Webull", (A, B) => `Your Robinhood trades made ${money(A.exp)} each; your Webull trades ${money(B.exp)}.`);
    cmp("Planning", "With a saved plan", "Without a plan", (A, B) => `Trades with a saved plan made ${money(A.exp)} each; trades without one made ${money(B.exp)}.`);
    const setupG = groups.find(g => g.title.startsWith("Setup")).rows, none = setupG[setupG.length - 1].s, anyS = st(T.filter(t => t.setups && t.setups.length));
    if (anyS && none && anyS.n >= 5 && none.n >= 5) lessons.push({ w: Math.abs(anyS.exp - none.exp) * Math.min(anyS.n, none.n), text: `Buys that matched one of the four setups made ${money(anyS.exp)} each; buys that matched none made ${money(none.exp)}.` });
    const timeG = groups.find(g => g.title === "When you bought").rows.filter(r => r.s && r.s.n >= 5).sort((a, b) => a.s.exp - b.s.exp);
    if (timeG.length >= 2 && timeG[0].s.exp < 0) lessons.push({ w: Math.abs(timeG[0].s.exp) * timeG[0].s.n, text: `Your weakest buying time is ${timeG[0].label}: ${money(timeG[0].s.exp)} a trade over ${timeG[0].s.n} trades. Your best is ${timeG[timeG.length - 1].label} (${money(timeG[timeG.length - 1].s.exp)}).` });
    if (all && all.avgWin != null && all.avgLoss != null && Math.abs(all.avgLoss) > all.avgWin && all.win < 0.6) lessons.push({ w: 1e9, text: `Your average loss (${money(all.avgLoss)}) is bigger than your average win (${money(all.avgWin)}) and you win ${(all.win * 100).toFixed(0)}% of the time. A stop set at entry, at most 1R, fixes the first half of that.` });
    lessons.sort((a, b) => b.w - a.w);
    return { all, groups, lessons: lessons.map(l => l.text), curve, maxDD: dd, worstStreak: worst };
  }

  /* ---------- earnings ----------
     Weekday sessions from `from` (YYYY-MM-DD, exclusive) to `to` (inclusive). Holidays are not removed, so this can
     count one session too many around a holiday; the warning errs early, never late. */
  function sessionsUntil(from, to) {
    if (!from || !to || to < from) return to === from ? 0 : null;
    let n = 0, t = Date.parse(from + "T12:00:00Z"); const end = Date.parse(to + "T12:00:00Z");
    while (t < end) { t += 86400000; const wd = new Date(t).getUTCDay(); if (wd !== 0 && wd !== 6) n++; }
    return n;
  }
  /* reports: [{date, timing}] from Robinhood. The next report on or after today; an "am" report today has already happened once the session opened. */
  function nextReport(reports, today, nyMin) {
    const up = (reports || []).filter(r => r.date && (r.date > today || (r.date === today && !(r.timing === "am" && nyMin >= 570)))).sort((a, b) => a.date < b.date ? -1 : 1)[0];
    if (!up) return null;
    const sess = sessionsUntil(today, up.date);
    // the gap risk lands on the first session after the report: the same day for "am", the next day for "pm"
    return Object.assign({}, up, { sessions: sess, gapIn: up.timing === "pm" ? sess + 1 : sess });
  }
  /* A holding through earnings: true when the report's gap would land within `hold` sessions. */
  const earningsInside = (rep, hold) => !!(rep && rep.gapIn != null && rep.gapIn <= hold);

  /* ---------- plans against trades ----------
     plans: [{id, sym, side, entry, stop, date (YYYY-MM-DD), hold}]. A round trip uses the latest long plan for the same
     symbol made on or up to 7 calendar days before its entry day. Adds plan, R (on the plan's risk), slip (entry
     against the planned entry), keptStop (exit no worse than the stop by more than a quarter of the risk) and overHold. */
  function matchPlans(trips, plans) {
    const E = En();
    trips.forEach(t => {
      const day = t.entryDay || E.ny(t.entryT).date, lim = new Date(Date.parse(day + "T12:00:00Z") - 7 * 86400000).toISOString().slice(0, 10);
      const p = (plans || []).filter(q => q.sym === t.symbol && (q.side || "long") === "long" && q.date <= day && q.date >= lim && q.entry > q.stop).sort((a, b) => a.date < b.date ? 1 : -1)[0];
      if (!p) { t.plan = null; return; }
      const risk = p.entry - p.stop;
      t.plan = p; t.R = (t.exitPx - t.entryPx) / risk; t.slip = t.entryPx / p.entry - 1;
      t.keptStop = t.exitPx >= p.stop - 0.25 * risk; t.overHold = p.hold ? sessionsUntil(day, E.ny(t.exitT).date) > p.hold : false;
    });
    const planned = trips.filter(t => t.plan);
    if (!planned.length) return { n: 0 };
    const R = planned.map(t => t.R), m = moments(R);
    // by the pre-trade checklist's verdict when the plan was saved (go / wait / no)
    const byCheck = {}; ["go", "wait", "no"].forEach(k => { const z = planned.filter(t => t.plan.check === k).map(t => t.R); if (z.length) byCheck[k] = { n: z.length, expR: z.reduce((a, b) => a + b, 0) / z.length, win: z.filter(r => r > 0).length / z.length }; });
    return { n: planned.length, expR: m.mean, win: R.filter(r => r > 0).length / R.length, brokeStop: planned.filter(t => !t.keptStop).length, overHold: planned.filter(t => t.overHold).length,
      avgSlip: planned.reduce((s, t) => s + t.slip, 0) / planned.length, worstR: Math.min(...R), byCheck };
  }

  /* ---------- managing an open position ----------
     pos: {entry, stop (initial), date (entry day), hold, halfTaken}. bars: daily, closed. Trailing stop: the highest
     high since entry minus 3 ATR (the Edge lab's trail), never under the initial stop; after half is taken at 1R the
     stop is at least break-even. Returns R now, the active stop and what to do. */
  function manage(pos, bars, last, today) {
    const E = En(), risk = pos.entry - pos.stop; if (!(risk > 0)) return null;
    const A = E.atr(bars, 14), a = A[A.length - 1];
    const since = bars.filter(b => b.d >= pos.date), hi = since.length ? Math.max(...since.map(b => b.h)) : pos.entry;
    let stop = pos.stop; if (a != null) stop = Math.max(stop, hi - 3 * a);
    if (pos.halfTaken) stop = Math.max(stop, pos.entry);
    const R = (last - pos.entry) / risk, held = sessionsUntil(pos.date, today);
    const todo = [];
    if (last <= stop) todo.push({ k: "exit", text: "At or under the stop: exit" });
    if (!pos.halfTaken && R >= 1) todo.push({ k: "half", text: "Up 1R: take half, move the stop to break-even" });
    if (pos.hold && held != null && held >= pos.hold) todo.push({ k: "time", text: `Held ${held} sessions, plan was ${pos.hold}: exit or re-plan` });
    return { R, stop, stopR: (stop - pos.entry) / risk, hi, atr: a, held, todo };
  }

  /* ---------- Bottom watch: you don't predict bottoms, you confirm them ----------
     idx: daily bars of an index fund (SPY or QQQ); vix: [{d, c}]; leaders: [{bars}] (optional, e.g. the list's stocks).
     1 Capitulation: in the last 25 sessions, a day down 2.5% or more on at least 2x the 50-day volume (the latest one).
     2 Fear spike: the VIX's highest close within 2 sessions of that day is at least 40% above its close 5 sessions before.
     3 Selling slows: the last 3 sessions' average range is at most 60% of the capitulation day's, and their average
       volume at most 70% of its volume (needs 3 sessions after it).
     4 Leaders hold up: of the list's stocks that beat the index over the 63 sessions before capitulation (top third),
       at least 60% have not traded below their capitulation-day low since.
     5 Follow-through day (O'Neil): the low is the lowest low since capitulation. Day 1 of a rally attempt is the first
       up close after that low. On day 4 or later, a close up 1.25% or more on higher volume than the day before
       confirms. A trade below the low resets the count ("undercut = start over"). */
  function bottomWatch(idx, vix, leaders) {
    const n = idx.length, E = En(); if (n < 80) return null;
    const v50 = E.sma(idx.map(b => b.v), 50), out = { signs: [] };
    let C = -1; for (let i = n - 1; i >= Math.max(1, n - 25); i--) { if (v50[i - 1] != null && idx[i].c / idx[i - 1].c - 1 <= -0.025 && idx[i].v >= 2 * v50[i - 1]) { C = i; break; } }
    if (C < 0) { out.capitulation = null; out.signs = [false, false, false, false, false]; out.state = "none"; return out; }
    const cb = idx[C];
    out.capitulation = { d: cb.d, ret: cb.c / idx[C - 1].c - 1, volX: cb.v / v50[C - 1], low: cb.l };
    // 2 fear
    const vi = new Map(vix.map((x, k) => [x.d, k])), kC = vi.get(cb.d);
    let fear = null;
    if (kC != null && kC >= 5) { let hi = -Infinity; for (let k = kC - 2; k <= Math.min(vix.length - 1, kC + 2); k++) hi = Math.max(hi, vix[k].c); fear = { from: vix[kC - 5].c, peak: hi, chg: hi / vix[kC - 5].c - 1 }; }
    out.fear = fear;
    // 3 selling slows
    let slows = null;
    if (n - 1 - C >= 3) { const last = idx.slice(n - 3), rng = b => b.h - b.l; slows = { rangeRatio: last.reduce((s0, b) => s0 + rng(b), 0) / 3 / rng(cb), volRatio: last.reduce((s0, b) => s0 + b.v, 0) / 3 / cb.v }; slows.ok = slows.rangeRatio <= 0.6 && slows.volRatio <= 0.7; }
    out.slows = slows;
    // 4 leaders
    let lead = null;
    if (leaders && leaders.length && C >= 63) {
      const ir = idx[C].c / idx[C - 63].c - 1;
      const rs = leaders.map(L => { const k = L.bars.findIndex(b => b.d === cb.d); if (k < 63) return null; return { L, k, rs: L.bars[k].c / L.bars[k - 63].c - 1 - ir }; }).filter(Boolean).sort((a, b) => b.rs - a.rs);
      const top = rs.slice(0, Math.max(1, Math.round(rs.length / 3)));
      if (top.length >= 3) { const held = top.filter(z => z.L.bars.slice(z.k + 1).every(b => b.l >= z.L.bars[z.k].l)).length; lead = { n: top.length, held, share: held / top.length, ok: held / top.length >= 0.6 }; }
    }
    out.leaders = lead;
    // 5 rally attempt and follow-through
    let low = C; for (let i = C + 1; i < n; i++) if (idx[i].l < idx[low].l) low = i;
    let day1 = -1; for (let i = low + 1; i < n; i++) if (idx[i].c > idx[i - 1].c) { day1 = i; break; }
    let ftd = null;
    if (day1 > 0) for (let i = day1 + 3; i < n; i++) { if (idx[i].c / idx[i - 1].c - 1 >= 0.0125 && idx[i].v > idx[i - 1].v) { ftd = { d: idx[i].d, ret: idx[i].c / idx[i - 1].c - 1, day: i - day1 + 1 }; break; } }
    out.rally = { lowD: idx[low].d, low: idx[low].l, day1: day1 > 0 ? idx[day1].d : null, dayCount: day1 > 0 ? n - day1 : 0, earliestFtdIn: day1 > 0 ? Math.max(0, 4 - (n - day1)) : null, ftd };
    out.signs = [true, !!(fear && fear.chg >= 0.4), !!(slows && slows.ok), !!(lead && lead.ok), !!ftd];
    out.state = ftd ? "confirmed" : out.signs.slice(0, 4).filter(Boolean).length >= 2 ? "forming" : "early";
    return out;
  }

  /* ---------- Movers: check a ranking's numbers, grade liquidity, and test what such moves did next ---------- */
  /* Does the broker's reported move match the price history? `k` sessions back from `price`; `todayInBars` says whether
     the last daily bar is the same session as `price`. Reverse splits, ticker changes and new listings fail this. */
  function checkMove(b, price, reported, k, todayInBars) {
    const n = b.length, ref = todayInBars ? n - 1 - k : n - k;
    if (!(price > 0) || reported == null || !isFinite(reported) || ref < 0 || !(b[ref] && b[ref].c > 0)) return { ok: null, hist: null };
    const hist = price / b[ref].c - 1;
    return { ok: Math.abs(hist - reported) <= Math.max(0.03, 0.25 * Math.abs(reported)), hist };
  }
  /* Trading liquidity: price, 20-day dollar volume and the live spread against your limits, and how big your position
     would be next to a day's trading. Deep: $100M+ a day and a spread of 0.1% or less; good: $20M+ and 0.3% or less. */
  function liquidityGrade(o) {
    const why = [];
    if (o.price != null && o.price < (o.minPrice || 0)) why.push("under $" + o.minPrice);
    if (o.dv20 == null) why.push("no volume history");
    else if (o.dv20 < (o.minDollarVol || 0)) why.push("under $" + Math.round(o.minDollarVol / 1e6) + "M a day");
    if (o.spread != null && o.maxSpread != null && o.spread > o.maxSpread) why.push("spread " + (o.spread * 100).toFixed(2) + "%");
    const share = o.position > 0 && o.dv20 > 0 ? o.position / o.dv20 : null;
    if (share != null && share > 0.01) why.push("your size is " + (share * 100).toFixed(1) + "% of a day's trading");
    const sp = o.spread == null ? 0 : o.spread;
    const key = why.length ? (share != null && share > 0.01 && why.length === 1 ? "thin" : "no") : o.dv20 >= 1e8 && sp <= 0.001 ? "deep" : o.dv20 >= 2e7 && sp <= 0.003 ? "good" : "thin";
    return { key, label: { deep: "Deep", good: "Good", thin: "Thin", no: "Avoid" }[key], why, share };
  }
  const MOVES = [
    { id: "g5", label: "5-day gainer (+15% or more)", dir: 1 },
    { id: "l5", label: "5-day loser (−15% or worse)", dir: -1 },
    { id: "gu", label: "Gap up (opens 4%+ above the close)", dir: 1 },
    { id: "gd", label: "Gap down (opens 4%+ below the close)", dir: -1 },
    { id: "vu", label: "Volume leader, up day (3× volume)", dir: 1 },
    { id: "vd", label: "Volume leader, down day (3× volume)", dir: -1 },
  ];
  /* Event study on the list's history: after each kind of move (counted at most once a week per stock), buy the next
     open and measure the return to the close 1, 5 and 10 sessions later, net of costs, against the same stocks' average
     5-day return over all liquid days. Each kind is split in two: on heavy volume or not (5-day moves); held or faded
     (gaps, by the gap day's close against its open); and for volume leaders, closing in the top or bottom half of the range. */
  function moverStudy(sets, o) {
    o = o || {}; const cost = o.cost == null ? 0.0005 : o.cost, H = [1, 5, 10];
    const ev = {}; MOVES.forEach(m => { ev[m.id] = []; });
    let baseSum = 0, baseN = 0;
    for (const s of sets) {
      const b = s.bars, x = s.x || prep(b), last = {};
      for (let i = 55; i < b.length - 11; i++) {
        if (x.v50[i - 1] == null || !liquid(b, x, i, o.liq)) continue;
        const e = b[i + 1].o; if (!(e > 0)) continue;
        const fw = H.map(h => b[i + h].c / e - 1 - 2 * cost);
        baseSum += fw[1]; baseN++;
        const r5 = b[i].c / b[i - 5].c - 1, gap = b[i].o / b[i - 1].c - 1, vx = b[i].v / x.v50[i - 1];
        const v5 = (b[i].v + b[i - 1].v + b[i - 2].v + b[i - 3].v + b[i - 4].v) / 5 >= 1.5 * x.v50[i - 1];
        const upper = b[i].h > b[i].l ? (b[i].c - b[i].l) / (b[i].h - b[i].l) >= 0.5 : true;
        const hit = (id, split) => { if (last[id] != null && i - last[id] < 5) return; last[id] = i; ev[id].push({ fw, split, sym: s.sym, d: b[i].d }); };
        if (r5 >= 0.15) hit("g5", v5); else if (r5 <= -0.15) hit("l5", v5);
        if (gap >= 0.04) hit("gu", b[i].c >= b[i].o); else if (gap <= -0.04) hit("gd", b[i].c <= b[i].o);
        if (vx >= 3) { if (b[i].c > b[i - 1].c) hit("vu", upper); else if (b[i].c < b[i - 1].c) hit("vd", !upper); }
      }
    }
    const base = baseN ? baseSum / baseN : 0;
    const stat = a => { const n = a.length; if (!n) return { n: 0, mean: null, win: null, t: null }; const m = a.reduce((s, v) => s + v, 0) / n; const sd = n > 1 ? Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1)) : 0; return { n, mean: m, win: a.filter(v => v > 0).length / n, t: sd > 0 ? m / (sd / Math.sqrt(n)) : null }; };
    const SPLIT = { g5: ["On heavy volume", "On light volume"], l5: ["On heavy volume", "On light volume"], gu: ["Gap held (closed above the open)", "Gap faded"], gd: ["Kept falling (closed below the open)", "Recovered from the open"], vu: ["Closed near the high", "Closed near the low"], vd: ["Closed near the low", "Closed near the high"] };
    const rows = MOVES.map(m => {
      const a = ev[m.id], h = {}; H.forEach((hh, k) => { h[hh] = stat(a.map(z => z.fw[k])); });
      const ex = stat(a.map(z => z.fw[1] - base));
      const sp = [true, false].map((v, k) => { const z = a.filter(q => q.split === v); const st = stat(z.map(q => q.fw[1] - base)); return { label: SPLIT[m.id][k], n: st.n, excess5: st.mean, win5: z.length ? z.filter(q => q.fw[1] > 0).length / z.length : null, t: st.t }; });
      let verdict;
      if (ex.n < 30) verdict = { key: "thin", text: "Too few cases on this list to say." };
      else if (ex.t != null && Math.abs(ex.t) >= 2 && Math.abs(ex.mean) >= 0.005) verdict = Math.sign(ex.mean) === m.dir ? { key: "cont", text: "Kept going: the next week beat a normal week in the same direction." } : { key: "rev", text: "Reversed: the next week went against the move." };
      else verdict = { key: "none", text: "No reliable edge: the next week looked like a normal week." };
      return { id: m.id, label: m.label, dir: m.dir, n: a.length, h, excess5: ex.mean, t: ex.t, split: sp, verdict, recent: a.slice().sort((p, q) => q.d < p.d ? -1 : 1).slice(0, 3).map(z => z.sym + " " + z.d) };
    });
    return { rows, base, days: baseN, names: sets.length };
  }

  /* ---------- Earnings events for the drift setup ---------- */
  /* results: Robinhood earnings rows [{eps: {estimate, actual}, report: {date, timing}}]. The reaction day is the report
     date for a report before the open ("am") and the next session otherwise. surprise = (actual - estimate) / |estimate|,
     with the estimate floored at 5 cents so tiny estimates don't explode it. */
  function earnEvents(b, results) {
    const out = [];
    for (const r of results || []) {
      const e = r && r.eps, rep = r && r.report; if (!e || !rep || !rep.date || e.actual == null || e.estimate == null) continue;
      const a = +e.actual, est = +e.estimate; if (!isFinite(a) || !isFinite(est)) continue;
      const i = b.findIndex(x => rep.timing === "am" ? x.d >= rep.date : x.d > rep.date); if (i < 1) continue;
      out.push({ i, d: b[i].d, report: rep.date, surprise: (a - est) / Math.max(Math.abs(est), 0.05), actual: a, estimate: est });
    }
    return out.sort((p, q) => q.i - p.i);   // newest first, so setupsAt checks the latest report
  }

  /* ---------- Forward record: how a logged signal actually went, on sessions after it was logged ---------- */
  /* sig: {date (the close the signal came from), entry, stop, target (null or Infinity for none), hold}. The buy-stop is
     good for the next session only. Same price-path rules as the backtest. */
  function resolveSignal(b, sig) {
    const k = b.findIndex(x => x.d > sig.date); if (k < 0) return { status: "pending" };
    const entry = +sig.entry, stop = +sig.stop, target = sig.target == null || !isFinite(+sig.target) ? Infinity : +sig.target, hold = sig.hold || 10;
    if (!(b[k].h >= entry)) return { status: "not filled", d: b[k].d };
    let filled = false, fill = null, exit = null, why = "", j = k;
    for (; j < b.length; j++) {
      const pts = pathOf(b[j]);
      for (let p = 0; p < pts.length && exit == null; p++) {
        const q = pts[p], a = p ? pts[p - 1] : null;
        if (!filled) { if (p === 0) { if (q >= entry) { filled = true; fill = q; } continue; } if (!(a < entry && q >= entry)) continue; filled = true; fill = entry; if (q >= target) { exit = target; why = "Target"; } continue; }
        if (p === 0) { if (q <= stop) { exit = q; why = "Stop"; } else if (q >= target) { exit = q; why = "Target"; } continue; }
        if (q <= stop && a > stop) { exit = stop; why = "Stop"; } else if (q >= target && a < target) { exit = target; why = "Target"; }
      }
      if (exit != null || !filled) break;
      if (j - k + 1 >= hold) { exit = b[j].c; why = "Time"; break; }
    }
    if (!filled) return { status: "not filled", d: b[k].d };
    const risk = fill - stop; if (!(risk > 0)) return { status: "bad stop" };
    const open = exit == null; if (open) { j = b.length - 1; exit = b[j].c; why = "Open"; }
    return { status: open ? "open" : "closed", fill, exit, R: (exit - fill) / risk, why, filledD: b[k].d, exitD: b[Math.min(j, b.length - 1)].d, bars: Math.min(j, b.length - 1) - k + 1 };
  }

  /* ---------- Insider buying clusters ---------- */
  /* tx: Webull insider rows [{insider_name, transaction_date, price, shares, side}]. Only open-market buys count (side BUY
     with a price above zero: grants and option awards come through at price 0). A cluster: 2 or more different insiders
     buying within 30 days. */
  const insiderKey = n => { const m = String(n || "").toLowerCase().match(/^([^(]+?)\s*\(([^)\s]+)/); return m ? m[1].trim() + "|" + m[2] : String(n || "").toLowerCase().trim(); };
  function insiderClusters(tx, o) {
    o = Object.assign({ days: 30, min: 2 }, o || {});
    const buys = (tx || []).filter(t => String(t.side).toUpperCase() === "BUY" && +t.price > 0 && +t.shares > 0 && t.transaction_date).map(t => ({ d: t.transaction_date, who: insiderKey(t.insider_name), value: +t.price * +t.shares })).sort((a, b) => a.d < b.d ? -1 : 1);
    const out = [];
    for (let i = 0; i < buys.length; i++) {
      const t0 = Date.parse(buys[i].d) - o.days * 864e5, win = buys.filter((z, k) => k <= i && Date.parse(z.d) >= t0), who = new Set(win.map(z => z.who));
      if (who.size < o.min) continue;
      const last = out[out.length - 1], c = { d: buys[i].d, insiders: who.size, value: win.reduce((s, z) => s + z.value, 0) };
      if (last && Date.parse(c.d) - Date.parse(last.d) <= o.days * 864e5) Object.assign(last, { end: c.d, insiders: Math.max(last.insiders, c.insiders), value: Math.max(last.value, c.value) });
      else out.push(Object.assign(c, { end: c.d }));
    }
    return { buys: buys.length, clusters: out, latest: out.length ? out[out.length - 1] : null };
  }

  /* ---------- Wash sales ---------- */
  /* sales: Robinhood realized trades [{symbol, timestamp, realized_gain, side}]. Buying a stock within 30 days after
     selling it at a loss defers that loss (IRS wash-sale rule). Shows the loss sales in the last 30 days and when the
     window closes. It cannot judge "substantially identical" securities (for example two funds on the same stock). */
  function washSale(sales, sym, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs, cut = now - 30 * 864e5;
    const hits = (sales || []).filter(t => t.symbol === sym && String(t.side || "sell").toLowerCase() === "sell" && +t.realized_gain < 0 && Date.parse(t.timestamp) >= cut);
    if (!hits.length) return { risk: false };
    const last = Math.max(...hits.map(t => Date.parse(t.timestamp)));
    return { risk: true, loss: hits.reduce((s, t) => s + +t.realized_gain, 0), lastSale: new Date(last).toISOString().slice(0, 10), clearAfter: new Date(last + 31 * 864e5).toISOString().slice(0, 10), n: hits.length };
  }

  /* ---------- Relative strength: the 12-month return skipping the latest month (Jegadeesh and Titman, 1993) ---------- */
  function momentum12_1(b) { const n = b.length; return n >= 253 && b[n - 253].c > 0 ? b[n - 22].c / b[n - 253].c - 1 : null; }
  /* RS rank for every bar: on each date, each name's 12-month return skipping the last month, ranked 1 to 99 among
     the names in sets that have that date. Writes x.rsr (array by bar index) so setupsAt and the backtest can use it
     point in time. sets: [{sym, bars, x}]. */
  function rsRankSeries(sets) {
    const byDate = new Map();
    for (const s of sets) { const b = s.bars; s.x.rsr = new Array(b.length).fill(null); for (let i = 252; i < b.length; i++) { const m = b[i - 21].c / b[i - 252].c - 1; if (!isFinite(m)) continue; if (!byDate.has(b[i].d)) byDate.set(b[i].d, []); byDate.get(b[i].d).push([s, i, m]); } }
    for (const list of byDate.values()) { if (list.length < 5) continue; list.sort((p, q) => p[2] - q[2]); list.forEach(([s, i], k) => { s.x.rsr[i] = Math.round(1 + 98 * k / (list.length - 1)); }); }
    return sets;
  }
  function rsRanks(sets) {
    const vals = sets.map(z => ({ sym: z.sym, m: momentum12_1(z.bars) })).filter(z => z.m != null).sort((a, b) => a.m - b.m), out = {};
    vals.forEach((z, k) => { out[z.sym] = { m: z.m, rank: vals.length > 1 ? Math.round(1 + 98 * k / (vals.length - 1)) : 50 }; });
    return out;
  }

  /* After each insider buying cluster (known 2 sessions after its last buy, the Form 4 deadline), the return from the next
     open over 63 and 126 sessions, minus SPY's over the same days. items: [{sym, clusters, bars}] */
  function insiderStudy(items, spy) {
    const H = [63, 126], ev = [], si = new Map((spy || []).map((b, k) => [b.d, k]));
    for (const it of items) {
      const b = it.bars || []; for (const c of it.clusters || []) {
        const j0 = b.findIndex(x => x.d > c.end); if (j0 < 0) continue; const j = j0 + 1; if (j + 1 >= b.length) continue;   // 2 sessions after the last buy
        const e = b[j + 1].o, ks = si.get(b[j + 1].d); if (!(e > 0)) continue;
        const fw = H.map(h => { if (j + h >= b.length) return null; const r = b[j + h].c / e - 1; const k2 = ks != null ? si.get(b[j + h].d) : null; return ks != null && k2 != null ? r - (spy[k2].c / spy[ks].o - 1) : null; });
        ev.push({ sym: it.sym, d: c.end, insiders: c.insiders, value: c.value, fw });
      }
    }
    const st = k => { const a = ev.map(z => z.fw[k]).filter(v => v != null); if (!a.length) return { n: 0 }; const m = a.reduce((x, y) => x + y, 0) / a.length; const sd = a.length > 1 ? Math.sqrt(a.reduce((x, v) => x + (v - m) ** 2, 0) / (a.length - 1)) : 0; return { n: a.length, excess: m, beat: a.filter(v => v > 0).length / a.length, t: sd > 0 ? m / (sd / Math.sqrt(a.length)) : null }; };
    return { events: ev.sort((a, b) => a.d < b.d ? 1 : -1), h63: st(0), h126: st(1) };
  }

  /* ---------- Indicators at a support test: RSI(14), MACD(12,26,9) and the short averages ---------- */
  /* At bar i: RSI(14) and its zone; the MACD histogram's sign and direction over 2 bars (momentum building or fading);
     the last MACD line/signal cross; EMA 8 against EMA 21 and SMA 20 against SMA 50, with the date of their last cross;
     and bullish divergence: a lower low than the lowest low 4 to 30 bars earlier while RSI or the MACD histogram is higher. */
  function indicatorsAt(b, i) {
    const E = En(); if (!b || i < 35 || i >= b.length) return null;
    const c = b.map(x => x.c), rsi = E.rsi(c, 14), m = E.macd(c), e8 = E.ema(c, 8), e21 = E.ema(c, 21), s20 = E.sma(c, 20), s50 = E.sma(c, 50);
    const lastCross = (a, z) => { for (let k = i; k > Math.max(1, i - 150); k--) { if (a[k] == null || z[k] == null || a[k - 1] == null || z[k - 1] == null) break; if ((a[k] > z[k]) !== (a[k - 1] > z[k - 1])) return { d: b[k].d, up: a[k] > z[k], ago: i - k }; } return null; };
    const h = m.hist[i], h2 = m.hist[i - 2];
    const mom = h == null || h2 == null ? null : h < 0 ? (h < h2 ? "bearish building" : "bearish fading") : (h > h2 ? "bullish building" : "bullish fading");
    let pj = -1; for (let k = Math.max(0, i - 30); k <= i - 4; k++) if (pj < 0 || b[k].l < b[pj].l) pj = k;
    const lowerLow = pj >= 0 && b[i].l < b[pj].l;
    return {
      d: b[i].d, close: c[i],
      rsi: rsi[i], rsiZone: rsi[i] == null ? null : rsi[i] <= 30 ? "oversold" : rsi[i] >= 70 ? "overbought" : "neutral",
      macd: m.line[i], signal: m.sig[i], hist: h, momentum: mom, macdCross: lastCross(m.line, m.sig),
      ema8: e8[i], ema21: e21[i], emaUp: e8[i] != null && e21[i] != null ? e8[i] > e21[i] : null, emaCross: lastCross(e8, e21),
      sma20: s20[i], sma50: s50[i], smaUp: s20[i] != null && s50[i] != null ? s20[i] > s50[i] : null, smaCross: lastCross(s20, s50),
      prevLow: pj >= 0 ? { d: b[pj].d, low: b[pj].l, rsi: rsi[pj], hist: m.hist[pj] } : null,
      rsiDivergence: !!(lowerLow && rsi[i] != null && rsi[pj] != null && rsi[i] > rsi[pj]),
      macdDivergence: !!(lowerLow && h != null && m.hist[pj] != null && h > m.hist[pj]),
    };
  }


  /* Accumulation from price and volume, at bar i (a daily-data stand-in for "institutions are buying", which needs
     quarterly 13F filings this desk cannot read):
     - up/down volume: volume on up-close days over volume on down-close days, last 50 sessions (IBD's U/D ratio);
     - accumulation and distribution days, last 25 sessions: a close up (down) 0.2% or more on higher volume than
       the day before (O'Neil's distribution-day count, both directions);
     - Chaikin money flow, 20 sessions: where the close sits in each day's range, weighted by volume (Chaikin).
     Each maps to 0-100 and the average is the score; grades A (80+) to E (under 20). */
  function accumulation(b, i) {
    if (!b || i < 50 || i >= b.length) return null;
    let up = 0, dn = 0; for (let k = i - 49; k <= i; k++) { if (b[k].c > b[k - 1].c) up += b[k].v; else if (b[k].c < b[k - 1].c) dn += b[k].v; }
    let acc = 0, dist = 0; for (let k = i - 24; k <= i; k++) { const r = b[k].c / b[k - 1].c - 1, more = b[k].v > b[k - 1].v; if (more && r >= 0.002) acc++; else if (more && r <= -0.002) dist++; }
    let mf = 0, vv = 0; for (let k = i - 19; k <= i; k++) { const rg = b[k].h - b[k].l; if (rg > 0) mf += ((b[k].c - b[k].l) - (b[k].h - b[k].c)) / rg * b[k].v; vv += b[k].v; }
    const ud = dn > 0 ? up / dn : (up > 0 ? 3 : 1), cmf = vv > 0 ? mf / vv : 0;
    const lin = (v, lo, hi) => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100));
    const score = Math.round((lin(ud, 0.7, 1.5) + lin(acc - dist, -6, 6) + lin(cmf, -0.2, 0.2)) / 3);
    const grade = score >= 80 ? "A" : score >= 60 ? "B" : score >= 40 ? "C" : score >= 20 ? "D" : "E";
    return { ud, acc, dist, cmf, score, grade };
  }
  /* Does the score predict? items: [{sym, bars}]. Every 5th session (a weekly cross-section), each liquid name gets
     its score; the forward return is from the next open to the close 21 and 63 sessions later. Returns are compared
     with the average of all names on the same date (excess), so a rising market doesn't flatter any grade. The
     t-statistic is shrunk for overlapping windows (21 sessions sampled every 5 overlap about 4 times; 63, about 12). */
  function accStudy(items, o) {
    o = Object.assign({ step: 5, liq: { minPrice: 5, minDollarVol: 5e6 } }, o || {});
    const H = [21, 63], byDate = new Map();
    for (const it of items) {
      const b = it.bars; if (!b || b.length < 120) continue; const x = it.x || prep(b);
      for (let i = 60; i + 1 < b.length; i += o.step) {
        if (!liquid(b, x, i, o.liq)) continue;
        const a = accumulation(b, i); if (!a) continue;
        const e = b[i + 1].o, fw = H.map(h => i + h < b.length ? b[i + h].c / e - 1 : null);
        const trend = x.s50[i] != null && b[i].c > x.s50[i];
        const d = b[i].d; if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push({ sym: it.sym, g: a.grade, s: a.score, trend, fw });
      }
    }
    const groups = [["A", z => z.g === "A"], ["B", z => z.g === "B"], ["C", z => z.g === "C"], ["D", z => z.g === "D"], ["E", z => z.g === "E"], ["AB+trend", z => (z.g === "A" || z.g === "B") && z.trend], ["DE", z => z.g === "D" || z.g === "E"]];
    const rows = groups.map(([id, f]) => {
      const out = { id, h: {} };
      H.forEach((h, k) => {
        const ex = []; let n = 0, win = 0, sum = 0;
        for (const list of byDate.values()) {
          const all = list.filter(z => z.fw[k] != null); if (all.length < 5) continue;
          const sel = all.filter(f); if (!sel.length) continue;
          const avg = all.reduce((s, z) => s + z.fw[k], 0) / all.length;
          sel.forEach(z => { ex.push(z.fw[k] - avg); n++; sum += z.fw[k]; if (z.fw[k] > avg) win++; });
        }
        const m = ex.length ? ex.reduce((s, v) => s + v, 0) / ex.length : null;
        const sd = ex.length > 1 ? Math.sqrt(ex.reduce((s, v) => s + (v - m) ** 2, 0) / (ex.length - 1)) : null;
        const eff = ex.length / (h / o.step);
        out.h[h] = { n, avg: n ? sum / n : null, excess: m, beat: n ? win / n : null, t: m != null && sd > 0 && eff > 1 ? m / (sd / Math.sqrt(eff)) : null };
      });
      return out;
    });
    const dates = [...byDate.keys()].sort();
    return { rows, dates: dates.length, from: dates[0] || null, to: dates[dates.length - 1] || null, names: new Set([].concat(...[...byDate.values()].map(l => l.map(z => z.sym)))).size };
  }
  /* EMA pullback, for testing: in a stacked uptrend (EMA 9 over 21 over 50, close over the 50-day), today's low
     touches the chosen EMA and the close holds above it. Buy above the high; stop a quarter ATR under the lower of
     the low and the EMA (clamped 0.75 to 2.5 ATR); target 2R; 10-day exit. n: 9, 21 or 50. */
  function emaPullbackFn(n) {
    return (b, x, i, liq) => {
      if (i < 252 || !liquid(b, x, i, liq)) return [];
      if (!x._e) { const c = b.map(z => z.c), E = En(); x._e = { 9: E.ema(c, 9), 21: E.ema(c, 21), 50: E.ema(c, 50) }; }
      const e9 = x._e[9][i], e21 = x._e[21][i], e50 = x._e[50][i], e = x._e[n][i], a = x.atr[i];
      if ([e9, e21, e50, e, a].some(v => v == null || !isFinite(v)) || !(e9 > e21 && e21 > e50 && b[i].c > x.s50[i])) return [];
      if (!(b[i].l <= e && b[i].c > e)) return [];
      const entry = b[i].h + 0.01, stop = clampStop(entry, Math.min(b[i].l, e) - 0.25 * a, a), risk = entry - stop;
      return [{ id: "ema" + n, label: "EMA " + n + " pullback", entry, stop, target: entry + 2 * risk, risk, rr: 2 }];
    };
  }
  /* ---------- Levels watch (a day-trading plan pasted as text) ----------
     parseLevels reads lists written like "$MEDS $1.55 / SUPPORT: $1.43 / $1.34 / BREAK & HOLD ABOVE: $1.60 /
     PULLBACK ENTRY 1: $1.43 / TARGET 1: $1.93 / EXTENDED TARGET: $2.50+". Returns [{sym, ref, brk, pb[], sup[], res[], tgt[]}]. */
  function parseLevels(text) {
    const out = []; let cur = null;
    const nums = s => (String(s).match(/\d*\.?\d+/g) || []).map(Number).filter(v => isFinite(v) && v > 0);
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim(); if (!line) continue;
      const head = line.match(/^\$([A-Z][A-Z0-9.]{0,9})\b\s*(.*)$/);
      if (head) { cur = { sym: head[1], ref: nums(head[2])[0] ?? null, brk: null, pb: [], sup: [], res: [], tgt: [] }; out.push(cur); continue; }
      if (!cur) continue;
      // "PULLBACK ENTRY 1: $1.43" (one value per line) or, without a colon, "PULLBACK ENTRY 3.35 / 3.10" (several)
      const m = line.match(/^([A-Za-z &]+?)\s*\d*\s*:\s*(.*)$/) || line.match(/^([A-Za-z &]+?)\s+(\$?\d[\d.]*(?:\s*\/\s*\$?\d[\d.]*)*\+?)\s*$/); if (!m) continue;
      const key = m[1].toUpperCase(), v = nums(m[2]); if (!v.length) continue;
      if (/BREAK/.test(key)) cur.brk = v[0];
      else if (/PULLBACK/.test(key)) cur.pb.push(...(line.includes(":") ? [v[0]] : v));
      else if (/SUPPORT/.test(key)) cur.sup.push(...v);
      else if (/RESIST/.test(key)) cur.res.push(...v);
      else if (/TARGET/.test(key)) cur.tgt.push(v[0]);
    }
    return out.filter(s => s.brk != null || s.pb.length || s.tgt.length);
  }
  /* levelState: where today's 5-minute bars stand against one stock's levels. Only completed bars count.
     brk "held": a bar closed above the break level on at least volMult x the average volume of today's earlier bars,
     and the last price is still above it; "tested": traded above it but not held. pb[k] "held": traded at or under the
     entry and the last price is back above it. lost: the last price is under the lowest support. tgt[k]: high reached it.
     VWAP rule (o.vwapHold, on by default): a break only counts as "held" while the last price is also above the session
     VWAP of these bars; above the level but under VWAP reads "above, under VWAP" (the move is fading).
     o.minHoldT (ms, optional): a bar that starts before it cannot be the holding bar (the opening-range rule: no
     breakout counts from the first 15 minutes, which are mostly overnight orders being filled). */
  function levelState(bars5, lv, o) {
    o = Object.assign({ volMult: 1.5, vwapHold: true }, o || {});
    const b = (bars5 || []).filter(x => x && isFinite(x.c)); if (!b.length) return { last: null, events: [] };
    const last = b[b.length - 1].c, hi = Math.max(...b.map(x => x.h)), lo = Math.min(...b.map(x => x.l)), ev = [];
    const vwap = b.some(x => x.v > 0) ? En().sessionVWAP(b).pop() : null, overVWAP = !o.vwapHold || vwap == null || last > vwap;
    if (lv.brk != null) {
      let held = null;
      for (let i = 0; i < b.length; i++) { const prev = b.slice(0, i), av = prev.length ? prev.reduce((s, x) => s + x.v, 0) / prev.length : null;
        if (b[i].c > lv.brk && (av == null || b[i].v >= o.volMult * av) && !(o.minHoldT != null && b[i].t < o.minHoldT)) { held = { t: b[i].t, vol: av ? b[i].v / av : null }; break; } }
      if (held && last > lv.brk && overVWAP) ev.push({ k: "brk", state: "held", level: lv.brk, t: held.t, vol: held.vol });
      else if (held && last > lv.brk) ev.push({ k: "brk", state: "above, under VWAP", level: lv.brk, vwap: +vwap.toFixed(4) });
      else if (hi > lv.brk) ev.push({ k: "brk", state: last > lv.brk ? "above, volume light" : "tested, failed", level: lv.brk });
    }
    (lv.pb || []).forEach((p, k) => { if (lo <= p) ev.push({ k: "pb" + (k + 1), state: last > p ? "held" : "under", level: p }); });
    const floor = (lv.sup || []).length ? Math.min(...lv.sup) : (lv.pb || []).length ? Math.min(...lv.pb) : null;
    if (floor != null && last < floor) ev.push({ k: "lost", state: "under the last support", level: floor });
    (lv.tgt || []).forEach((t, k) => { if (hi >= t) ev.push({ k: "tgt" + (k + 1), state: "reached", level: t }); });
    return { last, hi, lo, vwap: vwap == null ? null : +vwap.toFixed(4), events: ev };
  }
  /* premarketCheck: before the open, grade one stock's plan against its pre-market trading.
     pre = { last, hi, lo, vol } from today's pre-market 5-minute bars; prevClose = the last regular-session close.
     status: "void" (under the last support: the plan's floor is gone), "extended" (already above the break: the
     breakout happened before the open, so waiting for a pullback is the plan), "at entry" (within 2% of a pullback
     entry), or "in range". gap: % from the previous close; refGap: % from the plan's own reference price. */
  function premarketCheck(lv, pre, prevClose) {
    if (!lv || !pre || !(pre.last > 0)) return { sym: lv && lv.sym, status: "no extended-hours trades", last: null };
    const last = pre.last, floor = (lv.sup || []).length ? Math.min(...lv.sup) : (lv.pb || []).length ? Math.min(...lv.pb) : null;
    const pct = (a, b) => (b > 0 ? +((a / b - 1) * 100).toFixed(1) : null);
    let status = "in range", near = null;
    if (floor != null && last < floor) status = "void";
    else if (lv.brk != null && last > lv.brk) status = "extended";
    else { near = (lv.pb || []).find(p => Math.abs(last / p - 1) <= 0.02); if (near != null) status = "at entry"; }
    return { sym: lv.sym, status, last, hi: pre.hi, lo: pre.lo, vol: pre.vol, gap: pct(last, prevClose), refGap: pct(last, lv.ref),
      floor, brk: lv.brk, near, overBrk: lv.brk != null ? pct(last, lv.brk) : null };
  }
  /* spreadCheck: q = {bid, ask}. pct = (ask - bid) / midpoint x 100; "wide" over 1%, because buying and selling at
     once costs the whole spread before the stock moves. null without a two-sided quote. */
  function spreadCheck(q) {
    const b = +(q || {}).bid, a = +(q || {}).ask;
    if (!(b > 0) || !(a >= b)) return null;
    const pct = (a - b) / ((a + b) / 2) * 100;
    return { pct: +pct.toFixed(2), wide: pct > 1 };
  }
  /* exitPlan: at target 1 sell half, then move the stop on the rest to the entry price.
     targets: the plan's targets (the first one above the entry is used); shares, riskPerShare from the size. */
  function exitPlan(entry, shares, riskPerShare, targets) {
    const t1 = (targets || []).filter(v => v > entry).sort((a, b) => a - b)[0];
    if (!(shares > 0) || t1 == null || !(riskPerShare > 0)) return null;
    const half = shares === 1 ? 1 : Math.floor(shares / 2);   // one share cannot be split: sell it at target 1
    return Object.assign({ t1, sellAtT1: half, keep: shares - half, thenStop: +entry.toFixed(4), rAtT1: +((t1 - entry) / riskPerShare).toFixed(2) },
      shares === 1 ? { note: "1 share: too few to split, sell it at target 1" } : {});
  }
  /* entryPlans: every entry the plan names (the break level and each pullback entry), each with its stop (the
     nearest support or pullback level under it), shares for o.riskPct (default 1%) of o.account at o.mult
     (default 1, capped at o.capPct of the account, default 25%) and the exit plan. status (from premarketCheck)
     drops entries that no longer apply: none when "void"; no break entry when "extended" (it already broke). */
  function entryPlans(lv, o, status) {
    o = Object.assign({ riskPct: 0.01, mult: 1, capPct: 0.25, account: 0 }, o);
    if (!lv || status === "void") return [];
    const under = px => [...(lv.sup || []), ...(lv.pb || [])].filter(v => v < px).sort((a, b) => b - a)[0];
    const list = [];
    if (lv.brk != null && status !== "extended") list.push({ k: "brk", entry: lv.brk });
    (lv.pb || []).forEach((p, i) => list.push({ k: "pb" + (i + 1), entry: p }));
    return list.map(e => {
      const stop = under(e.entry);
      if (stop == null) return Object.assign(e, { stop: null, shares: null, exit: null, why: "no support under it for a stop" });
      const sz = sizePlan({ account: o.account, riskPct: o.riskPct, mult: o.mult, entry: e.entry, stop, capPct: o.capPct });
      const rps = e.entry - stop;
      const t1 = (lv.tgt || []).filter(v => v > e.entry).sort((a, b) => a - b)[0];
      return Object.assign(e, { stop, riskPct: +(rps / e.entry * 100).toFixed(1), t1: t1 == null ? null : t1,
        rAtT1: t1 == null ? null : +((t1 - e.entry) / rps).toFixed(2), shares: sz.shares, limitedBy: sz.limitedBy,
        exit: exitPlan(e.entry, sz.shares, rps, lv.tgt) });
    });
  }
  /* dilutionFlags: warning signs that a small company may sell new shares (which tends to sink the price).
     filings: [{form_type, date_filed}] from the SEC index; fund: {high52, low52, shares, float}; today: YYYY-MM-DD.
     high: an offering or shelf form (S-1, S-3, F-1, F-3, 424B*) in the last 30 days, or a price down 99%+ from its
           52-week high (repeated reverse splits); watch: a share-authorization proxy (DEF/PRE 14A, DEF 14C) in 30 days,
           a price down 90%+, or a float listed larger than the shares outstanding (stale count after a split, or new shares);
     news: an 8-K or 6-K in the last 3 days (the filing itself may be the reason for a move: read it). */
  function dilutionFlags(filings, fund, today) {
    const flags = [], days = d => (Date.parse(today) - Date.parse(d)) / 864e5;
    for (const f of filings || []) {
      const ft = String(f.form_type || "").toUpperCase(), age = days(f.date_filed);
      if (!(age >= 0)) continue;
      if (age <= 30 && /^(S-1|S-3|F-1|F-3)(\/A)?$|^424B/.test(ft)) flags.push({ level: "high", why: ft + " filed " + f.date_filed + " (offering or shelf)" });
      else if (age <= 30 && /^(DEF 14A|PRE 14A|DEF 14C|PRE 14C)$/.test(ft)) flags.push({ level: "watch", why: ft + " filed " + f.date_filed + " (shareholder vote: check for a share increase or reverse split)" });
      else if (age <= 30 && ft === "425") flags.push({ level: "watch", why: "425 filed " + f.date_filed + " (merger: new shares may be issued)" });
      else if (age <= 3 && /^(8-K|6-K)$/.test(ft)) flags.push({ level: "news", why: ft + " filed " + f.date_filed + " (read it)" });
    }
    const F = fund || {}, h = +F.high52, l = +F.low52, sh = +F.shares, fl = +F.float;
    if (h > 0 && l > 0) { const down = 1 - l / h;
      if (down >= 0.99) flags.push({ level: "high", why: "52-week low is " + (down * 100).toFixed(2) + "% under the high (likely repeated reverse splits)" });
      else if (down >= 0.9) flags.push({ level: "watch", why: "52-week low is " + (down * 100).toFixed(0) + "% under the high" }); }
    if (sh > 0 && fl > sh * 1.05) flags.push({ level: "watch", why: "float (" + Math.round(fl / 1e6) + "M) listed above shares outstanding (" + (sh / 1e6).toFixed(1) + "M): share count changed recently" });
    const rank = { high: 3, watch: 2, news: 1, none: 0 }, top = flags.reduce((m, f) => (rank[f.level] > rank[m] ? f.level : m), "none");
    return { level: flags.length ? top : "none", flags };
  }
  /* swingSetups: two daily swing setups from a stock's own price levels (the logic of tradingview/swing-setups.pine).
     Levels = swing highs and swing lows (piv bars each side) in the last `look` bars, plus the latest high not yet
     confirmed as a swing. ATR = simple average of the true range (atr bars).
     Setup 1, base bounce: zone = the latest swing low under the close, up to its candle body (0.1 to 0.5 ATR tall);
       stop = zone low - stop x ATR; targets = levels above the zone, each at least gap x ATR above the one before, at
       most capATR x ATR above the zone, up to maxT; extended = the close is more than ext % above the zone top.
     Setup 2, breakout close: trigger = the nearest level more than 0.25 ATR above the close (and within capATR);
       a daily close above it is the signal; stop = trigger - stop x ATR; targets as above, from the trigger.
     Returns null with under atr + 2 bars. */
  function swingSetups(bars, o) {
    o = Object.assign({ piv: 3, look: 120, atr: 14, gap: 1, stop: 0.25, maxT: 4, capATR: 6, ext: 25 }, o || {});
    const b = (bars || []).filter(x => x && isFinite(x.c)), i = b.length - 1;
    if (b.length < o.atr + 2) return null;
    let s = 0; for (let j = i - o.atr + 1; j <= i; j++) s += Math.max(b[j].h - b[j].l, Math.abs(b[j].h - b[j - 1].c), Math.abs(b[j].l - b[j - 1].c));
    const a = s / o.atr, from = Math.max(0, i - o.look + 1), c = b[i].c;
    const isPH = j => { for (let k = 1; k <= o.piv; k++) if (b[j - k].h >= b[j].h || b[j + k].h > b[j].h) return false; return true; };
    const isPL = j => { for (let k = 1; k <= o.piv; k++) if (b[j - k].l <= b[j].l || b[j + k].l < b[j].l) return false; return true; };
    const lv = []; let lo = null, lj = null;
    for (let j = Math.max(from, o.piv); j <= i - o.piv; j++) {
      if (isPH(j)) lv.push(b[j].h);
      if (isPL(j)) { lv.push(b[j].l); if (b[j].l < c) { lo = b[j].l; lj = j; } }
    }
    let rh = -Infinity; for (let j = Math.max(0, i - o.piv + 1); j <= i; j++) rh = Math.max(rh, b[j].h); lv.push(rh);
    if (lo == null) { lo = Infinity; for (let j = from; j <= i; j++) if (b[j].l < lo) { lo = b[j].l; lj = j; } }
    lv.sort((x, y) => x - y);
    const zHi = Math.min(Math.max(Math.min(b[lj].o, b[lj].c), lo + 0.1 * a), lo + 0.5 * a);
    const tg = f => { const out = []; let last = f; for (const v of lv) if (v > last + o.gap * a && v <= f + o.capATR * a && out.length < o.maxT) { out.push(v); last = v; } return out; };
    const trig = lv.find(v => v > c + 0.25 * a && v <= c + o.capATR * a), ext = (c / zHi - 1) * 100;
    return { atr: a, close: c,
      base: { lo, hi: zHi, date: b[lj].d, stop: lo - o.stop * a, targets: tg(zHi), extPct: ext, extended: ext > o.ext },
      breakout: trig == null ? null : { trigger: trig, stop: trig - o.stop * a, targets: tg(trig), closedAbove: c > trig } };
  }
  /* floatTurnover: today's volume as a multiple of the shares free to trade. The float can lag a reverse split or
     new shares (TWG listed a 44.5M float with 3.8M shares outstanding), so the smaller of float and shares is used.
     flag: "flipping" at 1x or more (the same shares are changing hands: buyers may be gone tomorrow), "heavy" at
     0.3x or more, else "normal"; null when neither count is known. */
  function floatTurnover(volume, float, shares) {
    const f = [float, shares].map(Number).filter(v => v > 0), base = f.length ? Math.min(...f) : null;
    if (!base || !(volume >= 0)) return null;
    const x = volume / base;
    return { x, base, flag: x >= 1 ? "flipping" : x >= 0.3 ? "heavy" : "normal" };
  }
  /* spikeFade: a spike-and-fade day in the last `within` completed bars: the high ran at least `minRun` (40%) or
     `minATR` (3) ATR above the previous close, and the close gave back at least half of that run. The spike high is
     the level a later move is likely to retest (STAK, Dec 7: 2.64 to 4.40 and back to 2.03). base = the lowest low
     since the spike; trigger = the highest high after the spike day (a break of the post-fade range); stop = base
     - stop x ATR. Returns the latest such day or null. */
  function spikeFade(bars, o) {
    o = Object.assign({ within: 10, minRun: 0.4, minATR: 3, atr: 14, stop: 0.25 }, o || {});
    const b = (bars || []).filter(x => x && isFinite(x.c)), i = b.length - 1;
    if (b.length < o.atr + 3) return null;
    for (let k = i; k >= Math.max(o.atr + 1, i - o.within + 1); k--) {
      const pc = b[k - 1].c, run = b[k].h - pc;
      let s = 0; for (let j = k - o.atr; j < k; j++) s += Math.max(b[j].h - b[j].l, Math.abs(b[j].h - b[j - 1].c), Math.abs(b[j].l - b[j - 1].c));
      const a = s / o.atr;
      if (!(pc > 0) || !(run > 0) || (run / pc < o.minRun && run < o.minATR * a)) continue;
      if (b[k].c > pc + 0.5 * run) continue;
      let base = b[k].l, trig = null;
      for (let j = k + 1; j <= i; j++) { base = Math.min(base, b[j].l); trig = trig == null ? b[j].h : Math.max(trig, b[j].h); }
      return { date: b[k].d, idx: k, prevClose: pc, high: b[k].h, close: b[k].c, runPct: run / pc * 100, gaveBack: (b[k].h - b[k].c) / run,
        atr: a, base, stop: base - o.stop * a, trigger: trig, target: b[k].h, daysAgo: i - k };
    }
    return null;
  }
  /* swingTrade: walk a trade forward from bar j (entry already filled at `entry` on bar j). The stop is checked first
     on every bar (a gap under it fills at the open), then target 1 (a gap over it fills at the open); a bar that
     touches both counts as a loss. sameBar = the entry filled inside bar j (a limit order touched): that bar can stop the
     trade but cannot reach the target, since its high may have come before the fill. After `hold` bars the trade is
     closed at that bar's close. R = gain / (entry - stop); ret = gain / entry. */
  function swingTrade(b, j, entry, stop, t1, hold, sameBar) {
    const risk = entry - stop; if (!(risk > 0)) return null;
    for (let k = j; k < Math.min(b.length, j + hold); k++) {
      const x = b[k], first = k === j && !sameBar;
      if (!first && x.l <= stop) { const px = Math.min(x.o, stop); return { out: "stop", exitIdx: k, px, R: (px - entry) / risk, bars: k - j + 1 }; }
      if (first && x.l <= stop) return { out: "stop", exitIdx: k, px: stop, R: -1, bars: 1 };
      if (x.h >= t1 && !(first === false && k === j && sameBar)) { const px = Math.max(x.o, t1); return { out: "t1", exitIdx: k, px, R: (px - entry) / risk, bars: k - j + 1 }; }
    }
    const k = Math.min(b.length, j + hold) - 1; if (k < j) return null;
    return { out: "time", exitIdx: k, px: b[k].c, R: (b[k].c - entry) / risk, bars: k - j + 1, open: j + hold > b.length };
  }
  /* swingBacktest: the swing setups of one stock replayed day by day, using only the bars known at each step.
     bars = daily bars oldest first ({d,o,h,l,c,v}); spy = SPY daily bars for the market tag (above its 50-day average).
     Setup 1, base bounce: the day's low touches the zone top (from the bars before that day) after the previous low was
       above it; entry at the zone top (or the open when it opens below), stop and target 1 as drawn. Tagged "ext" when
       the close before the touch was more than ext % above the zone (the "extended, wait for a pullback" case).
     Setup 2, breakout close: the close crosses above the trigger drawn the day before; entry at the next open (skipped
       when it opens under the stop or at/over target 1).
     Setup 4, breakout confirmed: setup 2 where the next day also closed above the trigger; entry at that day-2 close.
     Setup 3, spike retest: after a spike-and-fade day (spikeFade), the close crosses above the post-fade range high;
       entry at the next open, stop under the post-fade low, target = the spike high.
     One open trade per setup at a time; trades still open at the end are dropped. Skipped: entries under minPx, and
     stops closer than minRisk x ATR to the entry (a gap through such a stop costs dozens of R). */
  function swingBacktest(bars, spy, o) {
    o = Object.assign({ warm: 60, hold: 20, ext: 25, minRisk: 0.2, minPx: 0.5 }, o || {});
    const b = (bars || []).filter(x => x && isFinite(x.c) && x.c > 0), out = [];
    const mk = {}; if (spy && spy.length) { const E = En(), c = spy.map(x => x.c), m = E.sma(c, 50); spy.forEach((x, i) => { if (m[i] != null) mk[x.d] = x.c > m[i]; }); }
    let free1 = 0, free2 = 0, free3 = 0, free4 = 0;
    // a stop closer than minRisk x ATR to the entry is noise, and a trade under minPx is not playable: both are skipped
    const ok = (entry, stop, atr) => entry >= o.minPx && entry - stop >= o.minRisk * atr;
    for (let i = o.warm; i < b.length; i++) {
      const r = swingSetups(b.slice(Math.max(0, i - 200), i), o.swing);   // levels known before day i
      if (!r) continue;
      let v20 = 0, s50 = 0; for (let k = i - 20; k < i; k++) v20 += b[k].v / 20; for (let k = i - 50; k < i; k++) s50 += b[k].c / 50;
      // vol = the signal day's volume / the 20-day average before it; trend = the close before day i above its 50-day average
      const tag = { date: b[i].d, mkt: mk[b[i].d], px: b[i - 1].c, atrPct: r.atr / b[i - 1].c * 100, vol: v20 > 0 ? b[i].v / v20 : null, trend: b[i - 1].c > s50 };
      // setup 1
      if (i >= free1 && r.base && r.base.targets.length && b[i - 1].l > r.base.hi && b[i].l <= r.base.hi && b[i].o > r.base.stop && ok(Math.min(b[i].o, r.base.hi), r.base.stop, r.atr)) {
        const entry = Math.min(b[i].o, r.base.hi), t = swingTrade(b, i, entry, r.base.stop, r.base.targets[0], o.hold, true);
        if (t && !t.open) { out.push(Object.assign({ setup: 1, entry, stop: r.base.stop, t1: r.base.targets[0], ext: r.base.extPct > o.ext }, tag, t)); free1 = t.exitIdx + 1; }
      }
      // setup 2: the close of day i crosses the trigger drawn before day i
      if (i >= free2 && i + 1 < b.length && r.breakout && r.breakout.targets.length && b[i].c > r.breakout.trigger && b[i - 1].c <= r.breakout.trigger) {
        const entry = b[i + 1].o, t1 = r.breakout.targets[0];
        if (entry > r.breakout.stop && entry < t1 && ok(entry, r.breakout.stop, r.atr)) {
          const t = swingTrade(b, i + 1, entry, r.breakout.stop, t1, o.hold, false);
          if (t && !t.open) { out.push(Object.assign({ setup: 2, entry, stop: r.breakout.stop, t1 }, tag, t)); free2 = t.exitIdx + 1; }
        }
        // setup 4 = setup 2 confirmed: day 2 also closed above the trigger; entry at that close
        const e4 = b[i + 1].c;
        if (i >= free4 && e4 > r.breakout.trigger && e4 > r.breakout.stop && e4 < t1 && i + 2 < b.length && ok(e4, r.breakout.stop, r.atr)) {
          const t = swingTrade(b, i + 2, e4, r.breakout.stop, t1, o.hold, false);
          if (t && !t.open) { out.push(Object.assign({ setup: 4, entry: e4, stop: r.breakout.stop, t1 }, tag, t)); free4 = t.exitIdx + 1; }
        }
      }
      // setup 3: spike retest
      if (i >= free3 && i + 1 < b.length) {
        const s = spikeFade(b.slice(Math.max(0, i - 200), i));
        if (s && s.trigger != null && s.daysAgo >= 1 && b[i].c > s.trigger && b[i - 1].c <= s.trigger) {
          const entry = b[i + 1].o;
          if (entry > s.stop && entry < s.target && ok(entry, s.stop, s.atr)) {
            const t = swingTrade(b, i + 1, entry, s.stop, s.target, o.hold, false);
            if (t && !t.open) { out.push(Object.assign({ setup: 3, entry, stop: s.stop, t1: s.target, spikeRun: s.runPct }, tag, t)); free3 = t.exitIdx + 1; }
          }
        }
      }
    }
    return out;
  }
  /* swingStats: win rate and average R of backtest trades, overall and by tag. A "win" is target 1 before the stop. */
  function swingStats(trades) {
    const one = t => { const n = t.length; if (!n) return { n: 0 };
      const R = t.map(x => x.R).sort((a, b) => a - b), sum = R.reduce((a, b) => a + b, 0);
      return { n, win: t.filter(x => x.out === "t1").length / n, stop: t.filter(x => x.out === "stop").length / n, time: t.filter(x => x.out === "time").length / n,
        avgR: sum / n, medR: R[Math.floor(n / 2)], avgRet: t.reduce((a, x) => a + (x.px / x.entry - 1), 0) / n,
        bars: t.reduce((a, x) => a + x.bars, 0) / n }; };
    const res = {};
    for (const s of [1, 2, 3, 4]) {
      const t = trades.filter(x => x.setup === s);
      res[s] = { all: one(t), mktUp: one(t.filter(x => x.mkt === true)), mktDown: one(t.filter(x => x.mkt === false)),
        under5: one(t.filter(x => x.px < 5)), over5: one(t.filter(x => x.px >= 5)),
        vol2x: one(t.filter(x => x.vol >= 2)), volLow: one(t.filter(x => x.vol != null && x.vol < 1)),
        trendUp: one(t.filter(x => x.trend)), trendDown: one(t.filter(x => !x.trend)),
        best: one(t.filter(x => x.vol >= 2 && x.trend && x.mkt === true)) };
      if (s === 1) { res[s].ext = one(t.filter(x => x.ext)); res[s].notExt = one(t.filter(x => !x.ext)); }
    }
    return res;
  }
  /* catalystCheck: does the pre-market look like news? Price levels cannot see a catalyst coming (STAK gapped from 2.00
     to 3.09 before the open), but the pre-market can show one has arrived. pre = {last, vol} for today's pre-market;
     prevClose = the last regular close; fund = {float, shares, avgVol}. gap = last / prevClose - 1; xAvg = pre-market
     volume / the average daily volume; xFloat = pre-market volume / the shares free to trade (the smaller of float and
     shares). flag "catalyst" when the gap is 10% or more either way AND pre-market volume is at least 20% of a normal
     day or 5% of the float; "gap, thin volume" when it gapped on little volume (easy to fade); "quiet" otherwise.
     Read the news before acting on either. */
  function catalystCheck(pre, prevClose, fund) {
    if (!pre || !(pre.last > 0) || !(prevClose > 0)) return null;
    const f = fund || {}, gap = pre.last / prevClose - 1, vol = +pre.vol || 0;
    const base = [f.float, f.shares].map(Number).filter(v => v > 0), fl = base.length ? Math.min(...base) : null;
    const xAvg = f.avgVol > 0 ? vol / f.avgVol : null, xFloat = fl ? vol / fl : null;
    const big = Math.abs(gap) >= 0.1, heavy = (xAvg != null && xAvg >= 0.2) || (xFloat != null && xFloat >= 0.05);
    return { gapPct: +(gap * 100).toFixed(1), vol, xAvg: xAvg == null ? null : +xAvg.toFixed(2), xFloat: xFloat == null ? null : +xFloat.toFixed(3),
      dir: gap >= 0 ? "up" : "down", flag: big && heavy ? "catalyst" : big ? "gap, thin volume" : "quiet" };
  }
  /* followThrough: the day after a setup 2 signal. daily = completed daily bars (oldest first, today excluded);
     yesterday's trigger comes from swingSetups on the bars before yesterday. If yesterday CLOSED above it, today is
     day 2: "holding" while the live price stays above the trigger (confirmed at today's close), "failed" under it.
     Returns null when yesterday was not a signal day. */
  function followThrough(daily, live, o) {
    const d = (daily || []).filter(x => x && isFinite(x.c));
    if (d.length < 22 || !(live > 0)) return null;
    const r = swingSetups(d.slice(0, -1), o), y = d[d.length - 1];
    if (!r || !r.breakout || !(y.c > r.breakout.trigger)) return null;
    return { trigger: r.breakout.trigger, stop: r.breakout.stop, signalDate: y.d, signalClose: y.c, state: live > r.breakout.trigger ? "holding" : "failed" };
  }
  /* chaseCheck: is the price stretched too far to buy now? A label only, never a rule (untested; see the alert log).
     bars5: 5-minute bars, oldest first, the earlier session included so the 9-EMA and RSI(14) have a warm-up;
     today = the session date (YYYY-MM-DD, New York); atrD = the stock's daily ATR(14) on yesterday's bar.
     Four checks (the anti-chasing playbook's pre-buy list), "ok" when at least 3 pass:
       location: the last price is at most 0.5 x ATR above the session VWAP;
       momentum: the 5-minute RSI(14) is under 75;
       volume:   in a pullback (last close under the session high's bar close) the last 2 bars trade lighter than
                 today's average bar; at the highs, the last bar trades at least 1.5x today's average bar;
       floor:    a support (VWAP or the 5-minute 9-EMA) sits under the last price within 1 x ATR.
     verdict: "ok" (3+ pass), "extended" (fewer, above VWAP: stretched) or "weak" (fewer, under VWAP: falling, no floor).
     waitAt: the nearer of VWAP and the 9-EMA under the last price, the place to wait for. */
  function chaseCheck(bars5, today, atrD, o) {
    o = Object.assign({ locATR: 0.5, rsiMax: 75, pushVol: 1.5, floorATR: 1 }, o || {});
    const b = (bars5 || []).filter(x => x && isFinite(x.c) && isFinite(x.t));
    const tb = b.filter(x => En().ny(x.t).date === today);
    if (tb.length < 2 || !(atrD > 0)) return null;
    const c = b.map(x => x.c), last = c[c.length - 1];
    const vwap = En().sessionVWAP(tb).pop(), e9 = En().ema(c, 9).pop(), rsi = En().rsi(c, 14).pop();
    const avgV = tb.reduce((s, x) => s + x.v, 0) / tb.length;
    const hiBar = tb.reduce((m, x) => (x.h > m.h ? x : m), tb[0]), atHigh = last >= hiBar.c;
    const r2 = tb.slice(-2), lastV = tb[tb.length - 1].v;
    const floors = [vwap, e9].filter(x => x != null && x < last);
    const checks = {
      location: last - vwap <= o.locATR * atrD,
      momentum: rsi == null ? true : rsi < o.rsiMax,
      volume: atHigh ? lastV >= o.pushVol * avgV : r2.reduce((s, x) => s + x.v, 0) / r2.length < avgV,
      floor: floors.some(f => last - f <= o.floorATR * atrD),
    };
    const pass = Object.values(checks).filter(Boolean).length;
    // under VWAP with fewer than 3 passes is weakness (no support under it), not a stretch: a different warning
    const verdict = pass >= 3 ? "ok" : last < vwap ? "weak" : "extended";
    return { verdict, pass, checks, last, vwap: +vwap.toFixed(4), ema9: e9 == null ? null : +e9.toFixed(4),
      rsi: rsi == null ? null : +rsi.toFixed(1), extATR: +((last - vwap) / atrD).toFixed(2), waitAt: floors.length ? +Math.max(...floors).toFixed(4) : null };
  }
  /* ---------- Suggested levels: a next-day plan for stocks the user did not list ----------
     screenMovers: picks candidates from mover rows ({symbol, open, high, low, close|price, volume, change_ratio}).
     Keeps $minPx to $maxPx, up at least minChg, closed in the top part of the day's range (closePos), and at least
     minDollar of trading; ranks by dollars traded. */
  function screenMovers(rows, o) {
    o = Object.assign({ minPx: 0.2, maxPx: 20, minChg: 0.10, closePos: 0.6, minDollar: 2e6, max: 8 }, o || {});
    const seen = new Set();
    return (rows || []).map(r => {
      const c = +(r.close ?? r.price), h = +r.high, l = +r.low, v = +r.volume, chg = +r.change_ratio;
      return { sym: r.symbol, o: +r.open, h, l, c, v, chg, pos: h > l ? (c - l) / (h - l) : 1, dollar: c * v };
    }).filter(r => /^[A-Z][A-Z0-9.]{0,9}$/.test(r.sym || "") && !/USD$/.test(r.sym) && !seen.has(r.sym) && seen.add(r.sym)
      && r.c >= o.minPx && r.c <= o.maxPx && r.chg >= o.minChg && r.pos >= o.closePos && r.dollar >= o.minDollar)
      .sort((p, q) => q.dollar - p.dollar).slice(0, o.max);
  }
  /* suggestLevels: levels in the user's own format from a stock's daily bars (today's completed bar last).
     break = today's high; resistance = today's high and the next swing high of the last 60 sessions (or high + 0.5 ATR);
     supports / pullback entries = the three highest of today's low, today's midpoint, yesterday's close and high,
     the 9- and 21-day EMAs and the 20-day average that sit under the close, at least 0.25 ATR apart;
     targets = high + 0.5, 1 and 2 ATR (target 1 moves to the swing high when that sits 0.25 to 1 ATR above). */
  function suggestLevels(b, o) {
    o = Object.assign({ gap: 0.25 }, o || {});
    if (!b || b.length < 15) return null;
    // ATR capped at 35% of the price: split-scarred histories (huge reverse splits) inflate it past any usable level
    const i = b.length - 1, t = b[i], x = prep(b), a = Math.min(x.atr[i], 0.35 * t.c); if (!(a > 0)) return null;
    const r = v => +v.toFixed(t.c < 1 ? 3 : 2), h = t.h, c = t.c;
    const prior = b.slice(Math.max(0, i - 60), i).map(z => z.h).filter(v => v > h + o.gap * a);
    const swing = prior.length ? Math.min(...prior) : null;
    const cand = [[t.l, "today's low"], [(t.h + t.l) / 2, "today's midpoint"], [b[i - 1].c, "yesterday's close"], [b[i - 1].h, "yesterday's high"],
      [x.e9[i], "9-day EMA"], [x.e21[i], "21-day EMA"], [x.s20[i], "20-day average"]].filter(z => z[0] != null && z[0] < c).sort((p, q) => q[0] - p[0]);
    const sup = []; for (const z of cand) if (sup.length < 3 && sup.every(s => s[0] - z[0] >= o.gap * a)) sup.push(z);
    while (sup.length < 3) { const v = (sup.length ? sup[sup.length - 1][0] : c) - 0.5 * a; if (v < 0.3 * c) break; sup.push([v, "0.5 ATR lower"]); }
    const t1 = swing != null && swing <= h + a ? swing : h + 0.5 * a;
    const lv = { sym: null, ref: r(c), brk: r(h), sup: sup.map(z => r(z[0])), res: [r(h), r(swing != null ? swing : h + 0.5 * a)], pb: sup.map(z => r(z[0])),
      tgt: [r(t1), r(Math.max(h + a, t1 + 0.25 * a)), r(h + 2 * a)], why: { brk: "today's high", sup: sup.map(z => z[1]), t1: swing != null && swing <= h + a ? "swing high" : "high + 0.5 ATR" }, atr: a };
    return lv;
  }
  /* levelsText: one block in the user's pasted format, so parseLevels reads it back unchanged. */
  function levelsText(sym, lv, note) {
    const $ = v => "$" + v;
    return [`$${sym} ${$(lv.ref)}${note ? "  (" + note + ")" : ""}`, `SUPPORT: ${lv.sup.map($).join(" / ")}`, `RESISTANCE: ${lv.res.map($).join(" / ")}`,
      `BREAK & HOLD ABOVE: ${$(lv.brk)}`, ...lv.pb.map((p, k) => `PULLBACK ENTRY ${k + 1}: ${$(p)}`),
      `TARGET 1: ${$(lv.tgt[0])}`, `TARGET 2: ${$(lv.tgt[1])}`, `EXTENDED TARGET: ${$(lv.tgt[2])}+`].join("\n");
  }
  /* ---------- Day-trade guard (FINRA pattern day trader rule) ----------
     orders: [{symbol, side:"buy"|"sell", qty, t (ms)}] for ONE margin account. A day trade = shares bought and sold on the
     same New York day (buys then sells = one day trade however many orders; each later re-buy and sell that day = another).
     The window is the last 5 weekdays including today (market holidays are not skipped: a holiday in the window makes
     this count a little stricter than the broker's). A 4th day trade in 5 business days on a margin account worth under
     $25,000 marks it a pattern day trader. */
  function dayTradeGuard(orders, nowMs, o) {
    o = Object.assign({ equity: null, type: "margin", limit: 3, minEquity: 25000 }, o || {});
    const nyDate = t => En().ny(t).date;
    const addWeekdays = (ds, n) => { let d = new Date(ds + "T12:00:00Z"); while (n > 0) { d = new Date(d.getTime() + 864e5); const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) n--; } return d.toISOString().slice(0, 10); };
    const days = []; for (let d = new Date(nyDate(nowMs) + "T12:00:00Z"); days.length < 5; d = new Date(d.getTime() - 864e5)) { const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) days.push(d.toISOString().slice(0, 10)); }
    const inWin = new Set(days), trades = [], book = {};
    (orders || []).filter(x => x && x.symbol && x.qty > 0 && isFinite(x.t)).sort((a, b) => a.t - b.t).forEach(x => {
      // buys then sells = one day trade however many orders; a new buy after that sale starts the next one
      const d = nyDate(x.t), k = x.symbol + "|" + d, b = book[k] = book[k] || { open: 0, armed: false };
      if (x.side === "buy") { b.open += x.qty; b.armed = true; }
      else if (x.side === "sell" && b.open > 0) { b.open = Math.max(0, b.open - x.qty); if (b.armed) { b.armed = false; if (inWin.has(d)) trades.push({ d, sym: x.symbol, t: x.t }); } }
    });
    const count = trades.length, exempt = o.type !== "margin" || (o.equity != null && o.equity >= o.minEquity);
    const first = trades.length ? trades.map(z => z.d).sort()[0] : null;
    const state = exempt ? "exempt" : count > o.limit ? "flagged" : count === o.limit ? "last" : count === o.limit - 1 ? "careful" : "ok";
    return { count, left: exempt ? null : Math.max(0, o.limit - count), state, trades, window: { from: days[4], to: days[0] },
      dropOn: first ? addWeekdays(first, 5) : null, dropCount: first ? trades.filter(z => z.d === first).length : 0, exempt, type: o.type, equity: o.equity };
  }
  /* ---------- Small-cap risk: dilution, exchange status, float ----------
     fund: Robinhood fundamentals row (+ last: the latest price); filings: [{form_type, date_filed}]; splits: [{d, ratio}] (ratio > 1 = reverse split,
     e.g. 10 = 1-for-10); nowMs. Returns {level: "high"|"watch"|"low", flags: [{k, text, date?}]}. */
  function smallCapRisk(fund, filings, splits, nowMs) {
    const flags = [], day = 864e5, f = fund || {}, ago = d => (nowMs - Date.parse(d + "T12:00:00Z")) / day;
    const fl = (filings || []).filter(x => x && x.form_type && x.date_filed);
    const offer = fl.filter(x => /^(424B\d*|S-1|S-3|F-1|F-3)(\/A)?$/.test(x.form_type) && ago(x.date_filed) <= 90).sort((a, b) => b.date_filed.localeCompare(a.date_filed));
    if (offer.length) flags.push({ k: "offering", high: offer.some(x => /^424B/.test(x.form_type) && ago(x.date_filed) <= 30), text: `${offer.length} offering or shelf filing${offer.length === 1 ? "" : "s"} in 90 days (latest ${offer[0].form_type}, ${offer[0].date_filed})`, date: offer[0].date_filed });
    const holder = fl.filter(x => /^(PRE|DEF) 14[AC]$/.test(x.form_type) && ago(x.date_filed) <= 120).sort((a, b) => b.date_filed.localeCompare(a.date_filed));
    if (holder.length) flags.push({ k: "vote", high: false, text: `Shareholder action filed ${holder[0].date_filed} (${holder[0].form_type}): often a reverse split or more authorized shares`, date: holder[0].date_filed });
    const desc = (f.financial_status_description || "").trim();
    if (desc) flags.push({ k: "exchange", high: true, text: `Exchange status: ${desc}` });   // codes alone vary by exchange (CC0, CA0 are normal): only a stated problem counts
    const rs = (splits || []).filter(s => s.ratio > 1 && ago(s.d) <= 365);
    if (rs.length) flags.push({ k: "rsplit", high: true, text: `Reverse split${rs.length > 1 ? "s" : ""} in the last year: ${rs.map(s => "1-for-" + Math.round(s.ratio) + " on " + s.d).join(", ")}` });
    const flt = +f.float, cap = +f.market_cap;
    if (flt > 0 && flt < 10e6) flags.push({ k: "float", high: false, text: `Small float: ${(flt / 1e6).toFixed(1)}M shares (big swings on little buying or selling)` });
    if (cap > 0 && cap < 50e6) flags.push({ k: "micro", high: false, text: `Micro-cap: worth $${(cap / 1e6).toFixed(1)}M in total` });
    const hi = +f.high_52_weeks, px = +f.last || +f.open;
    if (hi > 0 && px > 0 && px / hi < 0.2) flags.push({ k: "crash", high: false, text: `${Math.round((1 - px / hi) * 100)}% under its 52-week high` });
    const level = flags.some(x => x.high) ? "high" : flags.length ? "watch" : "low";
    return { level, flags };
  }
  /* Splits from two price histories of the same dates: raw closes and split-adjusted closes. Where their ratio jumps, a
     split took effect. Returns [{d, ratio}] (ratio > 1 = reverse split). */
  function splitsFrom(raw, adj) {
    // raw / adjusted = the share-count factor still to come; it steps up by the split ratio on the day a reverse split takes effect
    const A = {}; (adj || []).forEach(b => { A[b.d] = b.c; });
    const pts = (raw || []).filter(b => A[b.d] > 0 && b.c > 0).map(b => ({ d: b.d, r: b.c / A[b.d] })), out = [];
    for (let i = 1; i < pts.length; i++) { const j = pts[i].r / pts[i - 1].r; if (j > 1.5 || j < 1 / 1.5) out.push({ d: pts[i].d, ratio: +j.toFixed(2) }); }
    return out;
  }
  /* ---------- Auto levels: the levels most day traders mark every morning ----------
     daily: completed daily bars before today; ext5: today's 5-minute bars with extended hours (pre-market from 4:00);
     reg5: today's regular-session 5-minute bars. Each value is null when its bars are missing. */
  function autoLevels(daily, ext5, reg5) {
    const E = En(), y = (daily || []).length ? daily[daily.length - 1] : null;
    const pre = (ext5 || []).filter(b => E.ny(b.t).min < 570), reg = (reg5 || []).filter(b => { const m = E.ny(b.t).min; return m >= 570 && m < 960; });
    let pv = 0, vv = 0; reg.forEach(b => { const tp = (b.h + b.l + b.c) / 3; pv += tp * b.v; vv += b.v; });
    const first = reg.length ? reg[0] : null;
    return { pdh: y ? y.h : null, pdl: y ? y.l : null, pdc: y ? y.c : null, pdDate: y ? y.d : null,
      pmh: pre.length ? Math.max(...pre.map(b => b.h)) : null, pml: pre.length ? Math.min(...pre.map(b => b.l)) : null,
      orh: first ? first.h : null, orl: first ? first.l : null, vwap: vv > 0 ? pv / vv : null, last: reg.length ? reg[reg.length - 1].c : null };
  }
  const AUTO_NAMES = { pdh: "yesterday's high", pdl: "yesterday's low", pdc: "yesterday's close", pmh: "pre-market high", pml: "pre-market low", orh: "first 5-minute high", orl: "first 5-minute low", vwap: "VWAP" };
  /* Which of the pasted levels sit within tol (1%) of an auto level: those are the levels two methods agree on. */
  function levelConfluence(lv, auto, tol) {
    tol = tol == null ? 0.01 : tol; const out = [], mine = [["break", lv.brk], ...(lv.pb || []).map((p, k) => ["pullback " + (k + 1), p]), ...(lv.tgt || []).map((p, k) => ["target " + (k + 1), p])].filter(z => z[1] != null);
    for (const [name, p] of mine) for (const k of Object.keys(AUTO_NAMES)) { const a = auto[k]; if (a != null && Math.abs(p / a - 1) <= tol) out.push({ mine: name, level: p, auto: k, autoName: AUTO_NAMES[k], at: a }); }
    return out;
  }
  /* ---------- Trade excursions: how far each closed trade went against you and for you ----------
     trip: {entryPx, exitPx, entryT, exitT}; bars: the stock's bars covering the trade (daily for multi-day trades, 5-minute
     for same-day ones); atr: ATR14 at entry (optional). mae = worst low / entry - 1, mfe = best high / entry - 1. */
  function excursion(trip, bars, atr) {
    const E = En(), d0 = E.ny(trip.entryT).date, d1 = E.ny(trip.exitT).date, sameDay = d0 === d1;
    const inT = (bars || []).filter(b => sameDay ? (b.t + 300000 > trip.entryT && b.t <= trip.exitT) : (b.d >= d0 && b.d <= d1));
    if (!inT.length) return null;
    const lo = Math.min(...inT.map(b => b.l), trip.exitPx, trip.entryPx), hi = Math.max(...inT.map(b => b.h), trip.exitPx, trip.entryPx);
    const mae = lo / trip.entryPx - 1, mfe = hi / trip.entryPx - 1, ret = trip.exitPx / trip.entryPx - 1, a = atr && atr > 0 ? atr / trip.entryPx : null;
    return { mae, mfe, ret, sameDay, maeATR: a ? mae / a : null, mfeATR: a ? mfe / a : null, kept: mfe > 0 ? Math.max(-1, ret / mfe) : null, gaveBack: mfe - ret };
  }
  /* Findings over many trades (each with an `ex` from excursion). */
  function excursionReport(trips) {
    const t = trips.filter(z => z.ex), w = t.filter(z => z.ex.ret > 0), l = t.filter(z => z.ex.ret <= 0);
    const q = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
    const winMae = q(w.map(z => z.ex.mae), 0.1), winMaeATR = q(w.filter(z => z.ex.maeATR != null).map(z => z.ex.maeATR), 0.1);
    const upFirst = l.filter(z => z.ex.mfeATR != null ? z.ex.mfeATR >= 1 : z.ex.mfe >= 0.05);
    const kept = w.map(z => z.ex.kept).filter(v => v != null);
    return { n: t.length, wins: w.length, losses: l.length, winMae, winMaeATR, lossMaeMedian: q(l.map(z => z.ex.mae), 0.5),
      upFirst: upFirst.length, keptMedian: q(kept, 0.5), gaveBackMedian: q(w.map(z => z.ex.gaveBack), 0.5) };
  }
  const PB = { normCdf, normInv, moments, deflatedSharpe, variance, gate, sizePlan, prep, SETUPS, setupsAt, simulate, rSummary, evidence, volShare, projRvol, orbPlan, halfHour, edgeReport, hpTrend, hpSeries, HP, bottomWatch, liquid, sessionsUntil, nextReport, earningsInside, matchPlans, manage, checkMove, liquidityGrade, MOVES, moverStudy, earnEvents, resolveSignal, insiderClusters, washSale, momentum12_1, rsRanks, insiderStudy, indicatorsAt, accumulation, accStudy, emaPullbackFn, rsRankSeries, parseLevels, levelState, premarketCheck, spreadCheck, exitPlan, entryPlans, dilutionFlags, swingSetups, spikeFade, swingTrade, swingBacktest, swingStats, catalystCheck, floatTurnover, followThrough, chaseCheck, screenMovers, suggestLevels, levelsText, dayTradeGuard, smallCapRisk, splitsFrom, autoLevels, levelConfluence, excursion, excursionReport, AUTO_NAMES };
  if (typeof module !== "undefined" && module.exports) module.exports = PB; else root.Playbook = PB;
})(typeof self !== "undefined" ? self : globalThis);
