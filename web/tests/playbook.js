globalThis.Engine = require(require('path').join(__dirname, '../engine.js'));
const P = require(require('path').join(__dirname, '../apps/playbook-core.js'));
const A = require(require('path').join(__dirname, '../apps/analytics.js'));
const assert = require('assert');
const near = (a, b, e = 1e-6) => assert(Math.abs(a - b) < e, a + ' != ' + b);
let n = 0; const ok = () => n++;

// normal distribution
near(P.normCdf(0), 0.5, 1e-7); near(P.normCdf(1.959964), 0.975, 1e-6); near(P.normCdf(-1), 0.158655, 1e-6);
for (const p of [0.001, 0.02, 0.3, 0.5, 0.9, 0.99, 0.9999]) near(P.normCdf(P.normInv(p)), p, 1e-6); ok();

// moments: symmetric sample has zero skew
{ const m = P.moments([1, 2, 3, 4, 5]); near(m.mean, 3); near(m.sd, Math.sqrt(2.5)); near(m.skew, 0); near(m.kurt, 1.7); ok(); }

// deflated Sharpe: one trial = probabilistic Sharpe; more trials lower it; zero Sharpe = 50%
{
  const one = P.deflatedSharpe({ sr: 0.2, n: 101, skew: 0, kurt: 3, trials: 1 });
  near(one.dsr, P.normCdf(0.2 * 10 / Math.sqrt(1 + 0.5 * 0.04)), 1e-9);
  const many = P.deflatedSharpe({ sr: 0.2, n: 101, skew: 0, kurt: 3, trials: 144, srVar: 0.01 });
  assert(many.dsr < one.dsr && many.sr0 > 0);
  // expected max of 144 draws from N(0, 0.1^2) is about 0.25, so a 0.2 Sharpe is no longer convincing
  near(many.sr0, 0.1 * ((1 - 0.5772156649) * P.normInv(1 - 1 / 144) + 0.5772156649 * P.normInv(1 - 1 / (144 * Math.E))), 1e-12);
  assert(many.dsr < 0.5);
  near(P.deflatedSharpe({ sr: 0, n: 50, trials: 1 }).dsr, 0.5, 1e-7); ok();
}

// sizing: risk-based, cap-based, gate-based
{
  let s = P.sizePlan({ account: 10000, riskPct: 0.01, mult: 1, entry: 50, stop: 48, capPct: 0.25 });
  assert.equal(s.shares, 50); assert.equal(s.limitedBy, 'risk'); near(s.riskDollars, 100); near(s.t2, 54);
  s = P.sizePlan({ account: 10000, riskPct: 0.01, mult: 1, entry: 50, stop: 48, capPct: 0.10 }); assert.equal(s.shares, 20); assert.equal(s.limitedBy, 'cap');
  s = P.sizePlan({ account: 10000, riskPct: 0.01, mult: 0.5, entry: 50, stop: 48, capPct: 1 }); assert.equal(s.shares, 25);
  s = P.sizePlan({ account: 10000, riskPct: 0.01, mult: 0, entry: 50, stop: 48, capPct: 1 }); assert.equal(s.shares, 0); assert.equal(s.limitedBy, 'gate');
  s = P.sizePlan({ account: 10000, riskPct: 0.01, entry: 50, stop: 52, capPct: 1 }); assert.equal(s.side, -1); near(s.t1, 48); ok();
}

// gate
const day = i => { const d = new Date(Date.UTC(2023, 0, 2) + i * 86400000).toISOString().slice(0, 10); return { d, t: Date.parse(d + 'T21:00:00Z') }; };
const series = (n, f, v) => Array.from({ length: n }, (_, i) => { const c = f(i); return Object.assign(day(i), { o: c, h: c * 1.005, l: c * 0.995, c, v: v ? v(i) : 1e6 }); });
{
  const up = series(300, i => 400 + i), calm = series(300, i => 14 + Math.sin(i) * 0.3 - (i > 280 ? 1 : 0));
  const g = P.gate(up, calm, 0.7); assert.equal(g.verdict, 'go'); assert.equal(g.mult, 1); assert(g.score >= 3);
  const down = series(300, i => 700 - i), wild = series(300, i => 20 + i * 0.07);
  const h = P.gate(down, wild, 0.2); assert.equal(h.verdict, 'aside'); assert.equal(h.sizeMult, 0);
  assert(h.volScale <= 1 && h.volScale >= 0.5);
  const mixed = P.gate(up, series(300, i => 20 + i * 0.03), 0.5); assert.equal(mixed.verdict, 'half'); ok();
}

// volume-shock setup and its simulated trade: entry above the high, stop under the low (clamped by ATR), target 2R
{
  const b = series(270, i => 100 + i * 0.05);
  const i = 262; b[i] = Object.assign(day(i), { o: 113, h: 115, l: 112.5, c: 114.8, v: 5e6 });   // 5x volume, up close, upper half
  b[i + 1] = Object.assign(day(i + 1), { o: 114.9, h: 117, l: 114.5, c: 116.5, v: 2e6 });          // trades through 115.01
  for (let k = i + 2; k < 270; k++) b[k] = Object.assign(day(k), { o: 116.5, h: 130, l: 116, c: 125, v: 1e6 });
  const x = P.prep(b); const s = P.setupsAt(b, x, i).find(z => z.id === 'volume');
  assert(s, 'volume setup found'); near(s.entry, 115.01);
  const a = x.atr[i]; const dist = Math.min(Math.max(115.01 - 112.49, 0.75 * a), 2.5 * a); near(s.stop, 115.01 - dist);
  near(s.target, 115.01 + 2 * dist);
  const tr = P.simulate(b, x, { hold: 10, cost: 0 }).filter(t => t.id === 'volume');
  assert.equal(tr.length, 1); near(tr[0].fill, 115.01); assert.equal(tr[0].why, 'Target'); near(tr[0].R, 2, 1e-9); ok();
  // a gap above the entry fills at the open
  const b2 = b.map(z => Object.assign({}, z)); b2[i + 1] = Object.assign(day(i + 1), { o: 116, h: 117, l: 115.5, c: 116.5, v: 2e6 });
  const t2 = P.simulate(b2, P.prep(b2), { hold: 10, cost: 0 }).find(t => t.id === 'volume'); near(t2.fill, 116); ok();
  // a stop and a target in the same bar count as the stop
  const b3 = b.map(z => Object.assign({}, z)); b3[i + 2] = Object.assign(day(i + 2), { o: 116, h: 140, l: 100, c: 120, v: 1e6 });
  const t3 = P.simulate(b3, P.prep(b3), { hold: 10, cost: 0 }).find(t => t.id === 'volume'); assert.equal(t3.why, 'Stop'); near(t3.R, -1, 1e-9); ok();
}

// evidence on random walks: no edge should be called real
{
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const sets = Array.from({ length: 12 }, (_, k) => { let p = 50; return { sym: 'R' + k, bars: Array.from({ length: 700 }, (_, i) => { const o = p; p = p * (1 + (rnd() - 0.5) * 0.04 + 0.0004); const h = Math.max(o, p) * (1 + rnd() * 0.01), l = Math.min(o, p) * (1 - rnd() * 0.01); return Object.assign(day(i), { o, h, l, c: p, v: 1e6 * (0.5 + rnd() * (rnd() < 0.03 ? 6 : 1)) }); }) }; });
  const ev = P.evaluate ? null : P.evidence(sets, { hold: 10, cost: 0.0005, trials: 20, priorSrs: [0.1, -0.05, 0.02] });
  assert.equal(ev.rows.length, 11); assert(ev.trials === 20); assert(ev.rows.every(r => r.volUp && r.volDown && r.volUp.n + r.volDown.n <= r.n));
  ev.rows.forEach(r => { if (r.n >= 30) assert(r.verdict.key !== 'holds' || r.deflated.dsr >= 0.95); });
  assert(ev.trades.length > 50, 'trades: ' + ev.trades.length); ok();
}

// volume curve and projected relative volume
near(P.volShare(0), 0); near(P.volShare(390), 1); near(P.volShare(30), 0.17); assert(P.volShare(200) > P.volShare(100));
near(P.projRvol(1.7e6, 1e7, 600), 1); ok();

// opening range breakout and half-hour momentum on synthetic 5-minute bars (New York 9:30 = 13:30 UTC in November... use EST date)
{
  const base = Date.parse('2026-01-06T14:30:00Z');   // 9:30 New York (EST)
  const bars = Array.from({ length: 78 }, (_, k) => { const t = base + k * 300000; const o = 100 + k * 0.05; return { t, o, h: o + 0.3, l: o - 0.1, c: o + 0.2, v: 1000 }; });
  const p = P.orbPlan(bars, 700); assert.equal(p.dir, 1); near(p.entry, 100.31); near(p.stop, 99.89); assert.equal(p.state, 'triggered');
  assert.equal(P.orbPlan(bars.slice(0, 1), 572).state, 'forming');
  const hh = P.halfHour(bars, 99, 940); assert.equal(hh.dir, 1); assert.equal(hh.state, 'window'); assert.equal(P.halfHour(bars, 99, 590).state, 'forming'); ok();
}

// edge report: groups, after-loss tagging, drawdown
{
  const T = (d, h) => Date.parse('2026-03-' + String(d).padStart(2, '0') + 'T' + String(h).padStart(2, '0') + ':00:00Z');
  const orders = [];
  for (let d = 2; d <= 27; d++) { const win = d % 3 !== 0; orders.push({ symbol: 'S' + d, side: 'buy', qty: 10, price: 10, t: T(d, 15) }, { symbol: 'S' + d, side: 'sell', qty: 10, price: win ? 11 : 8, t: T(d, 19) }); }
  const { trips } = A.roundTrips(orders);
  trips.forEach(t => { t.entryMin = 660; t.gate = 'go'; t.setups = []; });
  const r = P.edgeReport(trips);
  assert.equal(r.all.n, trips.length); assert(r.maxDD > 0); assert.equal(r.worstStreak, 1);
  const mind = r.groups.find(g => g.title === 'Your state of mind').rows;
  assert(mind[0].s.n + mind[1].s.n === trips.length - 1);
  assert(r.curve.length === trips.length); ok();
}

// liquidity: a thin name produces no setup; the same name passes with a lower bar
{
  const b = series(270, i => 100 + i * 0.05, () => 1000);   // $100k a day
  const i = 262; b[i] = Object.assign(day(i), { o: 113, h: 115, l: 112.5, c: 114.8, v: 5000 });
  const x = P.prep(b);
  assert(P.setupsAt(b, x, i).some(z => z.id === 'volume'));
  assert.equal(P.setupsAt(b, x, i, { minPrice: 5, minDollarVol: 5e6 }).length, 0);
  assert(P.setupsAt(b, x, i, { minPrice: 5, minDollarVol: 5e4 }).some(z => z.id === 'volume'));
  assert.equal(P.setupsAt(b, x, i, { minPrice: 200, minDollarVol: 0 }).length, 0); ok();
}

// earnings: weekday sessions, am/pm, and whether a hold crosses the gap
{
  assert.equal(P.sessionsUntil('2026-11-06', '2026-11-09'), 1);   // Friday to Monday
  assert.equal(P.sessionsUntil('2026-11-05', '2026-11-05'), 0);
  const reps = [{ date: '2026-08-01', timing: 'pm' }, { date: '2026-11-12', timing: 'pm' }, { date: '2026-11-05', timing: 'am' }];
  let r = P.nextReport(reps, '2026-11-05', 500); assert.equal(r.date, '2026-11-05'); assert.equal(r.gapIn, 0);   // before the open: still ahead
  r = P.nextReport(reps, '2026-11-05', 600); assert.equal(r.date, '2026-11-12'); assert.equal(r.sessions, 5); assert.equal(r.gapIn, 6);
  assert.equal(P.earningsInside(r, 10), true); assert.equal(P.earningsInside(r, 5), false);
  assert.equal(P.nextReport([{ date: '2026-01-01' }], '2026-11-05', 600), null); ok();
}

// plans matched to round trips: R on the planned risk, slip, a broken stop, the planning group
{
  const T = (d, h) => Date.parse('2026-03-' + String(d).padStart(2, '0') + 'T' + String(h).padStart(2, '0') + ':00:00Z');
  const { trips } = A.roundTrips([
    { symbol: 'X', side: 'buy', qty: 10, price: 10.1, t: T(3, 15) }, { symbol: 'X', side: 'sell', qty: 10, price: 12, t: T(6, 15) },
    { symbol: 'Y', side: 'buy', qty: 10, price: 20, t: T(4, 15) }, { symbol: 'Y', side: 'sell', qty: 10, price: 17, t: T(9, 15) },
    { symbol: 'Z', side: 'buy', qty: 10, price: 5, t: T(4, 15) }, { symbol: 'Z', side: 'sell', qty: 10, price: 6, t: T(5, 15) },
  ]);
  const plans = [{ sym: 'X', entry: 10, stop: 9, date: '2026-03-02', hold: 10 }, { sym: 'Y', entry: 20, stop: 19, date: '2026-03-04', hold: 2 }, { sym: 'Z', entry: 5, stop: 4, date: '2026-02-01' }];
  const m = P.matchPlans(trips, plans);
  assert.equal(m.n, 2);
  const x = trips.find(t => t.symbol === 'X'), y = trips.find(t => t.symbol === 'Y'), z = trips.find(t => t.symbol === 'Z');
  near(x.R, 1.9); near(x.slip, 0.01); assert.equal(x.keptStop, true);
  near(y.R, -3); assert.equal(y.keptStop, false); assert.equal(y.overHold, true); assert.equal(z.plan, null);
  assert.equal(m.brokeStop, 1); assert.equal(m.overHold, 1);
  const rep = P.edgeReport(trips); const g = rep.groups.find(q => q.title === 'Planning').rows;
  assert.equal(g[0].s.n, 2); assert.equal(g[1].s.n, 1); ok();
}

// managing a holding: trailing stop, half at 1R, break-even after half, time exit
{
  const b = series(60, i => 100 + i * 0.5);   // steady climb, ATR about 1
  const d0 = b[30].d, last = b[59].c;
  const r = P.manage({ entry: 115, stop: 110, date: d0, hold: 20 }, b, last, b[59].d);
  assert(r.R > 1); assert(r.todo.some(t => t.k === 'half')); assert(r.todo.some(t => t.k === 'time'));
  assert(r.stop > 110 && r.stop < last);
  const h = P.manage({ entry: 115, stop: 110, date: d0, halfTaken: true }, b, 114, b[59].d);
  assert(h.stop >= 115); assert(h.todo.some(t => t.k === 'exit'));
  assert.equal(P.manage({ entry: 10, stop: 11, date: d0 }, b, 10, b[59].d), null); ok();
}

// broker group appears only when there are Webull trades, and compares the two
{
  const T = (d) => Date.parse('2026-04-' + String(d).padStart(2, '0') + 'T15:00:00Z');
  const mk = (sym, d, px0, px1, broker) => { const r = A.roundTrips([{ symbol: sym, side: 'buy', qty: 10, price: px0, t: T(d) }, { symbol: sym, side: 'sell', qty: 10, price: px1, t: T(d + 2) }]).trips; r.forEach(t => { t.broker = broker; }); return r; };
  const rhOnly = [].concat(...[1, 4, 7, 10, 13, 16].map((d, k) => mk('R' + k, d, 10, k % 2 ? 11 : 9.5, 'rh')));
  assert(!P.edgeReport(rhOnly).groups.some(g => g.title === 'Broker'));
  const both = rhOnly.concat(...[2, 5, 8, 11, 14].map((d, k) => mk('W' + k, d, 10, 13, 'wb')));
  const g = P.edgeReport(both).groups.find(q => q.title === 'Broker');
  assert.equal(g.rows[0].s.n, 6); assert.equal(g.rows[1].s.n, 5); near(g.rows[1].s.exp, 30);
  assert(P.edgeReport(both).lessons.some(l => /your Webull trades \$30/.test(l))); ok();
}

// Hodrick-Prescott: the banded solver matches a dense solve; a straight line is its own trend; the one-sided last point
{
  const dense = (y, lam) => { // (I + lam D'D) x = y by Gaussian elimination
    const n = y.length, A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j ? 1 : 0));
    for (let r = 0; r < n - 2; r++) { const d = [1, -2, 1]; for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) A[r + a][r + c] += lam * d[a] * d[c]; }
    const M = A.map((row, i) => row.concat([y[i]]));
    for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]]; for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; } }
    const x = new Array(n).fill(0); for (let r = n - 1; r >= 0; r--) { let s0 = M[r][n]; for (let k = r + 1; k < n; k++) s0 -= M[r][k] * x[k]; x[r] = s0 / M[r][r]; } return x;
  };
  let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const [n, lam] of [[8, 1600], [30, 129600], [60, 6350400]]) {
    const y = Array.from({ length: n }, (_, i) => 100 + i * 0.3 + (rnd() - 0.5) * 5);
    const a = P.hpTrend(y, lam), b2 = dense(y, lam);
    a.forEach((v, i) => near(v, b2[i], 1e-6 * Math.max(1, Math.abs(b2[i]))));
  }
  const line = Array.from({ length: 50 }, (_, i) => 20 + 0.5 * i);
  P.hpTrend(line, 6350400).forEach((v, i) => near(v, line[i], 1e-6));
  // the one-sided series uses only the trailing window: its value at i equals the full filter run on c[i-251..i]
  const c = Array.from({ length: 300 }, (_, i) => 50 + 10 * Math.sin(i / 25) + (rnd() - 0.5));
  const hs = P.hpSeries(c), i = 280;
  near(hs.T[i], P.hpTrend(c.slice(i - 251, i + 1), P.HP.lambda).pop(), 1e-7);
  assert.equal(hs.T[250], null); assert(hs.fast[259] === null && hs.fast[260] != null && hs.slow[299] === null);
  // changing a future price never changes a past value
  const c2 = c.slice(); c2[299] += 50; assert.equal(P.hpSeries(c2).T[i], hs.T[i]);
  ok();
}

// HP setup: a fall then a steady rise produces a cross up, a trade with no target, and an exit when the trend turns down
{
  const n = 520, b = Array.from({ length: n }, (_, i) => { const c = i < 300 ? 100 - i * 0.1 : i < 420 ? 70 + (i - 300) * 0.4 : 118 - (i - 420) * 0.5; return Object.assign(day(i), { o: c, h: c * 1.01, l: c * 0.99, c, v: 1e6 }); });
  const x = P.prep(b);
  let first = -1; for (let i = 300; i < n; i++) if (P.setupsAt(b, x, i).some(s => s.id === 'hp')) { first = i; break; }
  assert(first > 300 && first < 420, 'cross up during the rise: ' + first);
  const s = P.setupsAt(b, x, first).find(z => z.id === 'hp'); assert.equal(s.target, Infinity); assert.equal(s.rr, null);
  const tr = P.simulate(b, x, { cost: 0 }).filter(t => t.id === 'hp');
  assert(tr.length >= 1); assert(['Trend turned', 'Time', 'Stop'].includes(tr[0].why));
  assert(tr.some(t => t.why === 'Trend turned' || t.why === 'Time'));
  ok();
}

// base breakout: decline, tight 30-session base, first close above it on volume; and the cases that must not fire
{
  const mk = (opts) => { opts = Object.assign({ fall: 0.45, width: 0.12, vol: 3, already: false }, opts);
    const b = []; let i = 0;
    for (; i < 230; i++) { const c = 100 - (100 * opts.fall) * (i / 229); b.push(Object.assign(day(i), { o: c, h: c * 1.01, l: c * 0.99, c, v: 1e6 })); }
    const lo = 100 * (1 - opts.fall), hi = lo * (1 + opts.width);
    for (; i < 290; i++) { const c = lo + (hi - lo) * (0.3 + 0.4 * ((i % 6) / 5)); b.push(Object.assign(day(i), { o: c, h: Math.min(c * 1.01, hi), l: Math.max(c * 0.99, lo), c, v: 1e6 })); }
    if (opts.already) b[i - 3] = Object.assign(day(i - 3), { o: hi, h: hi * 1.03, l: hi * 0.99, c: hi * 1.02, v: 1e6 });
    b.push(Object.assign(day(i), { o: hi, h: hi * 1.06, l: hi * 0.995, c: hi * 1.05, v: 1e6 * opts.vol }));
    return b; };
  const fires = b => P.setupsAt(b, P.prep(b), b.length - 1).find(z => z.id === 'base');
  const b = mk(), s = fires(b);
  assert(s, 'base breakout found'); near(s.entry, b[b.length - 1].h + 0.01);
  { const k = b.length - 1; let bh = -Infinity, bl = Infinity; for (let j = k - 30; j < k; j++) { bh = Math.max(bh, b[j].h); bl = Math.min(bl, b[j].l); }
    const mm = bh + (bh - bl); near(s.target, mm > s.entry + 0.5 * s.risk ? mm : s.entry + 2 * s.risk, 1e-9); }
  assert(s.stop < s.entry && s.risk <= 2.5 * P.prep(b).atr[b.length - 1] + 1e-9);
  assert(!fires(mk({ fall: 0.15 })), 'no setup without a real decline');
  assert(!fires(mk({ fall: 0.6, width: 1.0 })), 'no setup when the range is too wide'); assert(fires(mk({ fall: 0.6, width: 0.3 })), 'a 9% wide base after a 54% fall does fire');
  assert(!fires(mk({ vol: 1.1 })), 'no setup without heavy volume');
  ok();
}

// rally-base-rally retest: breakout from a tight base on volume, a rally, a quiet pullback to the base top
{
  const S = 200, b = []; let i = 0;   // S sessions of history first: setups need a year of bars
  for (; i < S + 60; i++) { const c = 20 + i * 0.1; b.push(Object.assign(day(i), { o: c, h: c * 1.005, l: c * 0.995, c, v: 1e6 })); }
  for (; i < S + 75; i++) { const c = 46 + ((i % 3) - 1) * 0.6; b.push(Object.assign(day(i), { o: c, h: c + 0.4, l: c - 0.4, c, v: 1e6 })); }   // base about 45-47
  b.push(Object.assign(day(i), { o: 47, h: 48.6, l: 46.9, c: 48.4, v: 3e6 })); i++;                                                   // breakout on 3x volume
  for (; i < S + 86; i++) { const c = 48.4 + (i - S - 75) * 0.5; b.push(Object.assign(day(i), { o: c, h: c + 0.3, l: c - 0.3, c, v: 1.2e6 })); }  // rally to about 53.4
  for (; i < S + 93; i++) { const c = 53 - (i - S - 85) * 0.85; b.push(Object.assign(day(i), { o: c + 0.2, h: c + 0.3, l: c - 0.2, c, v: 5e5 })); }  // quiet pullback
  const last = b.length - 1, x = P.prep(b);
  let bh = -Infinity; for (let k = S + 60; k < S + 75; k++) bh = Math.max(bh, b[k].h);
  assert(b[last].l <= bh * 1.01, 'pullback reaches the base top');
  const s = P.setupsAt(b, x, last).find(z => z.id === 'rbr');
  assert(s, 'retest found'); near(s.entry, b[last].h + 0.01);
  // the same pullback on heavy volume does not qualify
  const b2 = b.map(z => Object.assign({}, z)); for (let k = last - 2; k <= last; k++) b2[k].v = 3e6;
  assert(!P.setupsAt(b2, P.prep(b2), last).some(z => z.id === 'rbr'), 'heavy-volume pullback rejected');
  ok();
}

// bottom watch: capitulation, fear spike, slowing, a rally attempt, a follow-through day on day 4+, and an undercut reset
{
  const mkIdx = (after) => { const b = []; let p = 100;
    for (let i = 0; i < 120; i++) { p *= 1.001; b.push(Object.assign(day(i), { o: p, h: p * 1.004, l: p * 0.996, c: p, v: 1e6 })); }
    p *= 0.95; b.push(Object.assign(day(120), { o: p / 0.95, h: p / 0.95, l: p * 0.995, c: p, v: 3e6 }));   // capitulation: -5% on 3x volume
    after.forEach((a, k) => { const prev = b[b.length - 1].c, c = prev * (1 + a[0]); b.push(Object.assign(day(121 + k), { o: prev, h: Math.max(prev, c) * 1.001, l: Math.min(prev, c) * (a[2] || 0.999), c, v: a[1] })); });
    return b; };
  const vix = Array.from({ length: 140 }, (_, i) => ({ d: day(i).d, c: i >= 120 ? 28 : 16 }));
  // day1 +0.4%, day2 +0.2%, day3 +0.1%, day4 +1.6% on higher volume => follow-through
  const up = mkIdx([[0.004, 9e5], [0.002, 8e5], [0.001, 7e5], [0.016, 1.1e6]]);
  let w = P.bottomWatch(up, vix, null);
  assert.equal(w.capitulation.d, day(120).d); assert(w.signs[0] && w.signs[1]);
  assert(w.rally.ftd && w.rally.ftd.day === 4, 'follow-through on day 4'); assert.equal(w.state, 'confirmed');
  // a +1.6% day on day 3 is too early
  w = P.bottomWatch(mkIdx([[0.004, 9e5], [0.002, 8e5], [0.016, 1.1e6]]), vix, null); assert.equal(w.rally.ftd, null); assert.equal(w.rally.earliestFtdIn, 1);
  // selling slows: three quiet days after capitulation
  assert(P.bottomWatch(mkIdx([[0.001, 5e5], [-0.001, 5e5], [0.001, 5e5]]), vix, null).slows.ok);
  // undercut: a new low after day 1 restarts the count from the new low
  w = P.bottomWatch(mkIdx([[0.004, 9e5], [0.002, 8e5], [-0.03, 1.5e6, 0.98], [0.003, 8e5]]), vix, null);
  assert.equal(w.rally.lowD, day(123).d); assert.equal(w.rally.dayCount, 1);
  // no capitulation in a calm market
  const calm = Array.from({ length: 130 }, (_, i) => Object.assign(day(i), { o: 100, h: 100.5, l: 99.5, c: 100, v: 1e6 }));
  assert.equal(P.bottomWatch(calm, vix, null).state, 'none');
  ok();
}

// movers: the reported move must match the history; a reverse split does not
{
  const b = Array.from({ length: 40 }, (_, i) => Object.assign(day(i), { o: 10, h: 10, l: 10, c: i < 35 ? 10 : 12, v: 1e6 }));
  let c = P.checkMove(b, 12, 0.2, 5, true); assert.equal(c.ok, true); near(c.hist, 0.2);
  c = P.checkMove(b, 15.6, 0.3, 5, false); near(c.hist, 0.3); assert.equal(c.ok, true);   // today's bar not in yet: 5 back from the last bar + 1
  assert.equal(P.checkMove(b, 12, 49.7, 5, true).ok, false, 'a +4970% from a reverse split fails');
  assert.equal(P.checkMove(b, 12, null, 5, true).ok, null);
  ok();
}
// liquidity grade
{
  const L = o => P.liquidityGrade(Object.assign({ minPrice: 5, minDollarVol: 5e6, maxSpread: 0.005 }, o));
  assert.equal(L({ price: 100, dv20: 5e8, spread: 0.0005 }).key, 'deep');
  assert.equal(L({ price: 100, dv20: 5e7, spread: 0.002 }).key, 'good');
  assert.equal(L({ price: 100, dv20: 8e6, spread: null }).key, 'thin');
  assert.equal(L({ price: 3, dv20: 5e8 }).key, 'no');
  assert.equal(L({ price: 50, dv20: 5e8, spread: 0.01 }).key, 'no');
  const t = L({ price: 50, dv20: 6e6, position: 1.2e5 }); assert.equal(t.key, 'thin'); near(t.share, 0.02);
  ok();
}
// mover study: a stock that gaps up 5% every 20 days and then drifts up 1% a day for 5 days "keeps going"
{
  const b = []; let p = 50;
  for (let i = 0; i < 700; i++) {
    const ph = i % 20, prev = p;
    let o = prev; if (ph === 0 && i > 60) { o = prev * 1.05; p = o * 1.001; } else if (ph >= 1 && ph <= 5 && i > 60) p = prev * 1.01; else p = prev * (ph % 2 ? 0.9975 : 0.998);
    b.push(Object.assign(day(i), { o, h: Math.max(o, p) * 1.002, l: Math.min(o, p) * 0.998, c: p, v: ph === 0 && i > 60 ? 4e6 : 1e6 }));
  }
  const st = P.moverStudy([{ sym: 'X', bars: b }], { cost: 0 });
  const gu = st.rows.find(r => r.id === 'gu');
  assert(gu.n >= 30, 'gap cases ' + gu.n); assert(gu.h[5].mean > 0.03); assert.equal(gu.verdict.key, 'cont');
  assert.equal(st.rows.length, 6); assert.equal(st.rows.find(r => r.id === 'gd').n, 0);
  assert.equal(gu.split[0].n, gu.n, 'every gap closed above its open');
  ok();
}

// earnings drift: an 8% beat with a 4% up day on 3x volume fires 1-5 sessions later; a miss does not; hold 40, no target
{
  const b = []; let p = 50;
  for (let i = 0; i < 320; i++) { p *= 1.001; b.push(Object.assign(day(i), { o: p, h: p * 1.005, l: p * 0.995, c: p, v: 1e6 })); }
  const r = 300; b[r] = Object.assign(day(r), { o: b[r - 1].c * 1.03, h: b[r - 1].c * 1.05, l: b[r - 1].c * 1.02, c: b[r - 1].c * 1.04, v: 3e6 });
  for (let i = r + 1; i < 320; i++) { const c0 = b[i - 1].c * 1.001; b[i] = Object.assign(day(i), { o: c0, h: c0 * 1.005, l: c0 * 0.995, c: c0, v: 1e6 }); }
  const x = P.prep(b);
  const res = (act, est, date, timing) => [{ eps: { actual: String(act), estimate: String(est) }, report: { date, timing } }];
  x.earn = P.earnEvents(b, res(1.08, 1.0, b[r - 1].d, 'pm'));
  assert.equal(x.earn[0].i, r); near(x.earn[0].surprise, 0.08);
  assert(P.setupsAt(b, x, r + 2).some(z => z.id === 'pead' && z.target === Infinity && z.hold === 40), 'fires after the reaction day');
  assert(!P.setupsAt(b, x, r).some(z => z.id === 'pead'), 'not on the reaction day itself');
  assert(!P.setupsAt(b, x, r + 7).some(z => z.id === 'pead'), 'not after 5 sessions');
  x.earn = P.earnEvents(b, res(0.9, 1.0, b[r - 1].d, 'pm')); assert(!P.setupsAt(b, x, r + 2).some(z => z.id === 'pead'), 'a miss does not fire');
  x.earn = P.earnEvents(b, res(1.08, 1.0, b[r].d, 'am')); assert.equal(x.earn[0].i, r, 'a morning report reacts the same day');
  ok();
}
// forward record: not filled, stopped, target, time and still open
{
  const mk = arr => arr.map((z, i) => Object.assign(day(i), { o: z[0], h: z[1], l: z[2], c: z[3], v: 1e6 }));
  const b = mk([[10, 10.2, 9.8, 10], [10, 10.1, 9.9, 10], [10.1, 10.6, 10, 10.5], [10.5, 12.5, 10.4, 12.2]]);
  const sig = { date: b[0].d, entry: 10.5, stop: 9.5, target: 12, hold: 10 };
  assert.equal(P.resolveSignal(b, sig).status, 'not filled');   // next session's high 10.1 never reached 10.5
  const b2 = mk([[10, 10.2, 9.8, 10], [10.1, 10.6, 10, 10.5], [10.5, 12.5, 10.4, 12.2]]);
  let r = P.resolveSignal(b2, sig); assert.equal(r.status, 'closed'); assert.equal(r.why, 'Target'); near(r.R, 1.5);
  const b3 = mk([[10, 10.2, 9.8, 10], [10.1, 10.6, 10, 10.5], [10.4, 10.4, 9.2, 9.4]]);
  r = P.resolveSignal(b3, sig); assert.equal(r.why, 'Stop'); near(r.R, -1);
  r = P.resolveSignal(b2.slice(0, 2), Object.assign({}, sig, { target: null })); assert.equal(r.status, 'open');
  r = P.resolveSignal(b2, Object.assign({}, sig, { target: null, hold: 2 })); assert.equal(r.why, 'Time');
  assert.equal(P.resolveSignal(b2.slice(0, 1), sig).status, 'pending');
  ok();
}
// insider clusters ignore grants (price 0) and need two different insiders within 30 days; wash sales; momentum rank
{
  const tx = [{ side: 'BUY', price: '0', shares: '1000', insider_name: 'Roberts (Daniel John)', transaction_date: '2026-07-01' },
    { side: 'BUY', price: '10', shares: '1000', insider_name: 'Roberts (Daniel John)', transaction_date: '2026-08-01' },
    { side: 'BUY', price: '11', shares: '500', insider_name: 'Roberts (Daniel)', transaction_date: '2026-08-05' },
    { side: 'BUY', price: '12', shares: '2000', insider_name: 'Smith (Ann)', transaction_date: '2026-08-20' },
    { side: 'SELL', price: '13', shares: '9000', insider_name: 'Lee (Bo)', transaction_date: '2026-08-21' }];
  const c = P.insiderClusters(tx); assert.equal(c.buys, 3); assert.equal(c.clusters.length, 1); assert.equal(c.latest.insiders, 2); assert.equal(c.latest.d, '2026-08-20');
  assert.equal(P.insiderClusters(tx.slice(0, 3)).clusters.length, 0, 'the same person twice is not a cluster');
  const sales = [{ symbol: 'IREN', side: 'sell', realized_gain: '-562.1', timestamp: '2026-10-14T13:43:47Z' }, { symbol: 'IREN', side: 'sell', realized_gain: '3.68', timestamp: '2026-10-06T21:54:40Z' }];
  const w = P.washSale(sales, 'IREN', Date.parse('2026-11-09T12:00:00Z')); assert(w.risk); near(w.loss, -562.1); assert.equal(w.clearAfter, '2026-11-14');
  assert(!P.washSale(sales, 'IREN', Date.parse('2026-11-20T12:00:00Z')).risk); assert(!P.washSale(sales, 'CIFR', Date.parse('2026-11-09T12:00:00Z')).risk);
  const up = Array.from({ length: 260 }, (_, i) => ({ c: 10 * (1 + i / 100) })), dn = Array.from({ length: 260 }, (_, i) => ({ c: 10 * (1 - i / 400) }));
  const rk = P.rsRanks([{ sym: 'U', bars: up }, { sym: 'D', bars: dn }, { sym: 'S', bars: up.slice(0, 100) }]);
  assert.equal(rk.U.rank, 99); assert.equal(rk.D.rank, 1); assert.equal(rk.S, undefined);
  ok();
}
// insider study: excess over SPY from the open two sessions after the cluster
{
  const mk = (n, f) => Array.from({ length: n }, (_, i) => Object.assign(day(i), { o: f(i), h: f(i), l: f(i), c: f(i), v: 1e6 }));
  const stock = mk(300, i => 10 * (1 + 0.004 * i)), spy = mk(300, i => 100);
  const r = P.insiderStudy([{ sym: 'X', clusters: [{ end: day(10).d, insiders: 2, value: 1e6 }], bars: stock }], spy);
  assert.equal(r.events.length, 1); assert.equal(r.h63.n, 1); near(r.h63.excess, stock[12 + 63].c / stock[13].o - 1, 1e-9);
  ok();
}
// fair value gap retest: a 1+ ATR bullish gap above the 50-day, first touched later and held, fires once
{
  const b = []; let p = 50;
  for (let i = 0; i < 300; i++) { p *= 1.002; b.push(Object.assign(day(i), { o: p, h: p * 1.004, l: p * 0.996, c: p, v: 1e6 })); }
  const f = 280, base = b[f - 2].h;
  b[f - 1] = Object.assign(day(f - 1), { o: base, h: base * 1.08, l: base * 0.999, c: base * 1.07, v: 3e6 });
  b[f] = Object.assign(day(f), { o: base * 1.07, h: base * 1.1, l: base * 1.05, c: base * 1.09, v: 2e6 });   // low 5% above the high two days back
  for (let i = f + 1; i < 300; i++) b[i] = Object.assign(day(i), { o: base * 1.09, h: base * 1.095, l: base * 1.06, c: base * 1.08, v: 1e6 });
  b[290] = Object.assign(day(290), { o: base * 1.07, h: base * 1.075, l: base * 1.03, c: base * 1.06, v: 1e6 });   // first dip into the gap (top = base*1.05), close above its bottom
  const x = P.prep(b);
  const hit = P.setupsAt(b, x, 290).find(z => z.id === 'fvg');
  assert(hit, 'fires on the first retest'); { const a = x.atr[290], d = Math.min(Math.max(hit.entry - (base - 0.01), 0.75 * a), 2.5 * a); near(hit.stop, hit.entry - d, 1e-9); }
  b[291] = Object.assign(day(291), { o: base * 1.06, h: base * 1.07, l: base * 1.04, c: base * 1.06, v: 1e6 });
  assert(!P.setupsAt(b, P.prep(b), 291).some(z => z.id === 'fvg'), 'only the first touch counts');
  ok();
}
// indicators at a support test: a falling series is oversold with bearish MACD and bearish crosses; a V-bounce turns them
{
  const mk = f => Array.from({ length: 120 }, (_, i) => { const p = f(i); return Object.assign(day(i), { o: p, h: p * 1.01, l: p * 0.99, c: p, v: 1e6 }); });
  const down = mk(i => i < 60 ? 100 + i * 0.2 : 112 - (i - 60) * 0.8);
  const a = P.indicatorsAt(down, 119);
  assert.equal(a.rsiZone, 'oversold'); assert(a.hist < 0); assert.equal(a.emaUp, false); assert.equal(a.smaUp, false); assert(a.emaCross && !a.emaCross.up);
  const v = mk(i => i < 100 ? 100 + i * 0.2 - (i > 80 ? (i - 80) * 1.2 : 0) : 96 + (i - 100) * 0.9);
  const b = P.indicatorsAt(v, 119); assert(b.momentum === 'bearish fading' || /bullish/.test(b.momentum)); assert(b.rsi > 50);
  assert.equal(P.indicatorsAt(down, 10), null);
  ok();
}
// accumulation: heavy up days and closes near the highs grade A; the mirror image grades E; a study runs
{
  const mk = upHeavy => { const b = []; let p = 50; for (let i = 0; i < 160; i++) { const up = i % 2 === 0; p *= up ? 1.01 : 0.992; const v = (up === upHeavy) ? 2e6 : 1e6; const c = p, h = p * 1.01, l = p * 0.99; b.push(Object.assign(day(i), { o: p, h, l, c: upHeavy ? h - (h - l) * 0.1 : l + (h - l) * 0.1, v })); } return b; };
  const A = P.accumulation(mk(true), 159), Z = P.accumulation(mk(false), 159);
  assert.equal(A.grade, 'A'); assert(A.ud > 1.5 && A.cmf > 0.2 && A.acc > A.dist);
  assert.equal(Z.grade, 'E'); assert(Z.ud < 1 && Z.cmf < 0);
  assert.equal(P.accumulation(mk(true), 30), null);
  const S = P.accStudy(['A', 'B', 'C', 'D', 'E', 'F'].map((s, k) => ({ sym: s, bars: mk(k % 2 === 0) })), { liq: null });
  assert(S.rows.find(r => r.id === 'A').h[21].n > 0 && S.dates > 0);
  ok();
}
// 21 EMA pullback: a stacked uptrend whose low tags the 21-day EMA and closes above it fires; a close below it does not
{
  const b = []; let p = 50; for (let i = 0; i < 300; i++) { p *= 1.003; b.push(Object.assign(day(i), { o: p, h: p * 1.005, l: p * 0.995, c: p, v: 2e6 })); }
  let x = P.prep(b); const e = x.e21[298];
  b[299] = Object.assign(day(299), { o: b[298].c, h: b[298].c * 1.002, l: e * 0.999, c: e * 1.01, v: 2e6 });
  x = P.prep(b); const hit = P.setupsAt(b, x, 299).find(z => z.id === 'ema21');
  assert(hit, 'fires on the touch'); near(hit.target, hit.entry + 2 * hit.risk, 1e-9); assert(hit.stop < hit.entry && hit.risk <= 2.5 * x.atr[299] + 1e-9);
  b[299] = Object.assign(day(299), { o: b[298].c, h: b[298].c, l: e * 0.98, c: e * 0.99, v: 2e6 });
  assert(!P.setupsAt(b, P.prep(b), 299).some(z => z.id === 'ema21'), 'a close under the EMA does not count');
  ok();
}
// momentum buildup: a leader (RS rank 70+) that dips and turns back up fires; the same chart without a rank does not
{
  const mk = (drift, dipLen, dip, up) => { const b = []; let p = 50; for (let i = 0; i < 320; i++) { let r = drift; if (i >= 290 && i < 290 + dipLen) r = -dip; else if (i >= 290 + dipLen) r = up; p *= 1 + r; b.push(Object.assign(day(i), { o: p, h: p * 1.006, l: p * 0.994, c: p, v: 2e6 })); } return b; };
  const sets = [[0.003, 4, 0.015, 0.008], [0.0005, 0, 0, 0.0005], [0, 0, 0, 0], [-0.001, 0, 0, -0.001], [0.001, 0, 0, 0.001], [0.002, 0, 0, 0.002]].map((a, k) => { const b = mk(...a); return { sym: 'S' + k, bars: b, x: P.prep(b) }; });
  P.rsRankSeries(sets);
  const top = sets[0];
  assert(top.x.rsr[301] >= 70, 'strongest name ranks high'); assert(sets[3].x.rsr[301] <= 30, 'weakest ranks low'); assert.equal(top.x.rsr[100], null, 'no rank before 252 bars');
  const h = P.setupsAt(top.bars, top.x, 301).find(z => z.id === 'mom');
  assert(h, 'fires on the turn'); assert.equal(h.target, Infinity); assert.equal(h.hold, 20); assert(h.stop < h.entry);
  assert(!P.setupsAt(top.bars, P.prep(top.bars), 301).some(z => z.id === 'mom'), 'without an RS rank it never fires');
  ok();
}
{ // levels watch: parse a pasted day-trading plan and read 5-minute bars against it
  const txt = `🌅 SIX PREMARKET WATCHLIST\n\n$MEDS $1.55\nSUPPORT: $1.43 / $1.34 / $1.25\nRESISTANCE: $1.60 / $1.93\nBREAK & HOLD ABOVE: $1.60\nPULLBACK ENTRY 1: $1.43\nPULLBACK ENTRY 2: $1.34\nPULLBACK ENTRY 3: $1.25\nTARGET 1: $1.93\nTARGET 2: $2.00\nEXTENDED TARGET: $2.50+\n\n$MSS  $1.10\nBREAK & HOLD ABOVE: $1.21\nPULLBACK ENTRY 1: $1.05\nTARGET 1: $1.50\nI'll be looking for volume.`;
  const L = P.parseLevels(txt);
  assert.deepEqual(L.map(s => s.sym), ['MEDS', 'MSS']);
  assert.deepEqual(L[0], { sym: 'MEDS', ref: 1.55, brk: 1.6, pb: [1.43, 1.34, 1.25], sup: [1.43, 1.34, 1.25], res: [1.6, 1.93], tgt: [1.93, 2, 2.5] });
  const bar = (t, o, h, l, c, v) => ({ t, o, h, l, c, v });
  // light-volume poke above 1.60, then a heavy close above it that holds; the low tagged entry 1 earlier
  const b1 = [bar(1, 1.5, 1.52, 1.42, 1.5, 100), bar(2, 1.5, 1.62, 1.49, 1.59, 100), bar(3, 1.59, 1.66, 1.58, 1.64, 400), bar(4, 1.64, 1.7, 1.62, 1.68, 150)];
  const s1 = P.levelState(b1, L[0]);
  assert.equal(s1.last, 1.68);
  const brk = s1.events.find(e => e.k === 'brk'); assert.equal(brk.state, 'held'); assert.equal(brk.t, 3); near(brk.vol, 4, 1e-9);
  assert.equal(s1.events.find(e => e.k === 'pb1').state, 'held');
  assert(!s1.events.some(e => e.k === 'lost' || e.k.startsWith('tgt')));
  // break on light volume only, then back under: tested, failed; a later drop under the last support
  const b2 = [bar(1, 1.5, 1.52, 1.45, 1.5, 100), bar(2, 1.5, 1.63, 1.49, 1.61, 110), bar(3, 1.6, 1.6, 1.2, 1.22, 120)];
  const s2 = P.levelState(b2, L[0]);
  assert.equal(s2.events.find(e => e.k === 'brk').state, 'tested, failed');
  assert.equal(s2.events.find(e => e.k === 'lost').level, 1.25);
  assert.equal(s2.events.find(e => e.k === 'pb3').state, 'under');
  // a target reached
  assert(P.levelState([bar(1, 1.6, 1.95, 1.6, 1.9, 100)], L[0]).events.some(e => e.k === 'tgt1'));
  assert.deepEqual(P.levelState([], L[0]).events, []);
  ok();
}
{ // day-trade guard: same-day buy then sell = one day trade; last 5 weekdays; margin under $25k
  const ny = (d, hm) => Date.parse(d + 'T' + hm + ':00-05:00');
  const now = ny('2026-11-24', '15:00');   // Tuesday; window = Nov 18 (Wed) to Nov 24
  const o = [
    { symbol: 'MEDS', side: 'buy', qty: 100, t: ny('2026-11-24', '09:40') }, { symbol: 'MEDS', side: 'buy', qty: 50, t: ny('2026-11-24', '09:50') },
    { symbol: 'MEDS', side: 'sell', qty: 150, t: ny('2026-11-24', '10:30') },                       // 1 (two buys, one sell)
    { symbol: 'AKAN', side: 'buy', qty: 10, t: ny('2026-11-23', '10:00') }, { symbol: 'AKAN', side: 'sell', qty: 5, t: ny('2026-11-23', '11:00') },
    { symbol: 'AKAN', side: 'sell', qty: 5, t: ny('2026-11-23', '12:00') },                         // 1 (second sell closes nothing new)
    { symbol: 'RAYA', side: 'buy', qty: 10, t: ny('2026-11-18', '10:00') }, { symbol: 'RAYA', side: 'sell', qty: 10, t: ny('2026-11-18', '10:30') }, // 1, oldest day
    { symbol: 'KO', side: 'buy', qty: 1, t: ny('2026-11-17', '10:00') }, { symbol: 'KO', side: 'sell', qty: 1, t: ny('2026-11-17', '15:00') },   // outside the window
    { symbol: 'IREN', side: 'buy', qty: 5, t: ny('2026-11-20', '10:00') }, { symbol: 'IREN', side: 'sell', qty: 5, t: ny('2026-11-23', '10:00') }, // overnight: not a day trade
  ];
  const g = P.dayTradeGuard(o, now, { equity: 670, type: 'margin' });
  assert.equal(g.count, 3); assert.equal(g.state, 'last'); assert.equal(g.left, 0);
  assert.deepEqual(g.window, { from: '2026-11-18', to: '2026-11-24' });
  assert.equal(g.dropOn, '2026-11-25'); assert.equal(g.dropCount, 1);
  assert.equal(P.dayTradeGuard(o, now, { equity: 30000 }).state, 'exempt');
  assert.equal(P.dayTradeGuard(o, now, { type: 'cash' }).state, 'exempt');
  assert.equal(P.dayTradeGuard(o.slice(0, 3), now, { equity: 670 }).state, 'ok');
  ok();
}
{ // small-cap risk flags and split detection
  const now = Date.parse('2026-11-22T12:00:00Z');
  const fund = { float: '2880337', market_cap: '7576193', high_52_weeks: '33.125', last: 1.55, financial_status_indicator: 'CC0', financial_status_description: '' };
  const filings = [{ form_type: '424B5', date_filed: '2026-11-17' }, { form_type: '424B5', date_filed: '2026-11-16' }, { form_type: 'PRE 14C', date_filed: '2026-11-16' }, { form_type: 'S-1/A', date_filed: '2026-11-10' }, { form_type: '10-Q', date_filed: '2026-11-13' }, { form_type: 'S-1', date_filed: '2026-01-07' }];
  const r = P.smallCapRisk(fund, filings, [], now);
  assert.equal(r.level, 'high');
  assert.deepEqual(r.flags.map(f => f.k), ['offering', 'vote', 'float', 'micro', 'crash']);
  assert(/3 offering or shelf filings/.test(r.flags[0].text), r.flags[0].text);
  const ak = P.smallCapRisk({ financial_status_indicator: 'CC4', financial_status_description: 'Noncompliant', market_cap: '11058709', float: '2388212' }, [], [{ d: '2026-06-01', ratio: 20 }], now);
  assert.deepEqual(ak.flags.filter(f => f.high).map(f => f.k), ['exchange', 'rsplit']);
  assert.equal(P.smallCapRisk({ market_cap: '5e10', float: '1e9', financial_status_indicator: 'CC0' }, [], [], now).level, 'low');
  // a 1-for-10 reverse split on Jun 2: adjusted closes before it are 10x the raw ones
  const raw = [{ d: '2026-05-29', c: 0.3 }, { d: '2026-06-01', c: 0.28 }, { d: '2026-06-02', c: 2.9 }, { d: '2026-06-03', c: 3.0 }];
  const adj = [{ d: '2026-05-29', c: 3.0 }, { d: '2026-06-01', c: 2.8 }, { d: '2026-06-02', c: 2.9 }, { d: '2026-06-03', c: 3.0 }];
  assert.deepEqual(P.splitsFrom(raw, adj), [{ d: '2026-06-02', ratio: 10 }]);
  assert.deepEqual(P.splitsFrom(adj, adj), []);
  ok();
}
{ // auto levels, confluence with a pasted plan, and trade excursions
  const T = (hm) => Date.parse('2026-11-23T' + hm + ':00-05:00');
  const bar = (hm, o, h, l, c, v) => ({ t: T(hm), o, h, l, c, v });
  const daily = [{ d: '2026-11-20', t: Date.parse('2026-11-20T21:00:00Z'), o: 0.75, h: 1.43, l: 0.86, c: 1.34, v: 9e7 }];
  const ext = [bar('04:00', 1.4, 1.62, 1.38, 1.6, 1e6), bar('08:00', 1.6, 2.05, 1.58, 1.9, 2e6), bar('09:30', 1.86, 1.96, 1.66, 1.78, 5e6)];
  const reg = [bar('09:30', 1.86, 1.96, 1.66, 1.78, 4e6), bar('09:35', 1.78, 1.8, 1.7, 1.72, 2e6)];
  const a = P.autoLevels(daily, ext, reg);
  assert.equal(a.pdh, 1.43); assert.equal(a.pdl, 0.86); assert.equal(a.pdc, 1.34);
  assert.equal(a.pmh, 2.05); assert.equal(a.pml, 1.38); assert.equal(a.orh, 1.96); assert.equal(a.orl, 1.66);
  near(a.vwap, ((1.96 + 1.66 + 1.78) / 3 * 4e6 + (1.8 + 1.7 + 1.72) / 3 * 2e6) / 6e6, 1e-9);
  const lv = P.parseLevels('$MEDS $1.55\nBREAK & HOLD ABOVE: $1.60\nPULLBACK ENTRY 1: $1.43\nPULLBACK ENTRY 2: $1.34\nTARGET 1: $1.93')[0];
  const cf = P.levelConfluence(lv, a);
  assert.deepEqual(cf.map(z => z.mine + '=' + z.auto), ['pullback 1=pdh', 'pullback 2=pdc']);
  assert.deepEqual(P.autoLevels([], [], []), { pdh: null, pdl: null, pdc: null, pdDate: null, pmh: null, pml: null, orh: null, orl: null, vwap: null, last: null });
  // a same-day trade: bought 1.70 at 09:40, sold 1.75 at 10:00; the low after entry was 1.62 and the high 1.90
  const r5 = [bar('09:35', 1.7, 1.72, 1.6, 1.7, 1), bar('09:40', 1.7, 1.9, 1.62, 1.85, 1), bar('09:55', 1.85, 1.86, 1.74, 1.75, 1), bar('10:05', 1.75, 2.5, 1.0, 1.2, 1)];
  const ex = P.excursion({ entryPx: 1.7, exitPx: 1.75, entryT: T('09:41'), exitT: T('10:00') }, r5, 0.17);
  near(ex.mae, 1.62 / 1.7 - 1); near(ex.mfe, 1.9 / 1.7 - 1); near(ex.maeATR, (1.62 / 1.7 - 1) / 0.1); assert.equal(ex.sameDay, true);
  near(ex.kept, (1.75 / 1.7 - 1) / (1.9 / 1.7 - 1));
  // a multi-day trade on daily bars
  const dd = [{ d: '2026-11-02', l: 9.5, h: 10.2 }, { d: '2026-11-03', l: 8.8, h: 10.5 }, { d: '2026-11-04', l: 9.9, h: 12.0 }, { d: '2026-11-05', l: 7, h: 13 }];
  const ex2 = P.excursion({ entryPx: 10, exitPx: 11, entryT: Date.parse('2026-11-02T15:00:00Z'), exitT: Date.parse('2026-11-04T20:00:00Z') }, dd);
  near(ex2.mae, -0.12); near(ex2.mfe, 0.2); assert.equal(ex2.maeATR, null);
  const rep = P.excursionReport([{ ex }, { ex: ex2 }, { ex: { mae: -0.1, mfe: 0.06, ret: -0.08, maeATR: -2, mfeATR: 1.2, kept: -1, gaveBack: 0.14 } }, { ex: null }]);
  assert.equal(rep.n, 3); assert.equal(rep.wins, 2); assert.equal(rep.losses, 1); assert.equal(rep.upFirst, 1);
  ok();
}
{ // chase check: a label for "stretched too far to buy now"
  const mk = (day, i, o, c, v) => ({ t: Date.parse(day + 'T14:30:00Z') + i * 300000, o, h: Math.max(o, c) + 0.01, l: Math.min(o, c) - 0.01, c, v });
  const prev = []; for (let i = 0; i < 30; i++) prev.push(mk('2026-12-02', i, 10, 10, 1000));
  // a vertical run: every bar higher on rising volume, far above VWAP, RSI pinned high -> extended
  const run = prev.slice(); for (let i = 0; i < 12; i++) run.push(mk('2026-12-03', i, 10 + i * 0.1, 10.1 + i * 0.1, 1000 + i * 100));
  const a = P.chaseCheck(run, '2026-12-03', 0.5);
  assert.equal(a.verdict, 'extended'); assert.equal(a.checks.location, false); assert.equal(a.checks.momentum, false); assert(a.rsi >= 75);
  assert(a.extATR > 0.5); assert(a.waitAt != null && a.waitAt < a.last, 'points to a floor under the price');
  // a push, then a light-volume pullback that sits on VWAP -> ok
  const pull = prev.slice(); [10, 10.2, 10.4, 10.3, 10.25, 10.2].forEach((c, i) => pull.push(mk('2026-12-03', i, i ? [10, 10.2, 10.4, 10.3, 10.25][i - 1] : 10, c, [3000, 3000, 3000, 800, 600, 500][i])));
  const b = P.chaseCheck(pull, '2026-12-03', 0.5);
  assert.equal(b.verdict, 'ok'); assert.equal(b.checks.location, true); assert.equal(b.checks.volume, true); assert.equal(b.checks.floor, true);
  // a steady slide under VWAP with nothing below: weak, not extended
  const slide = prev.slice(); for (let i = 0; i < 12; i++) slide.push(mk('2026-12-03', i, 10 - i * 0.05, 9.95 - i * 0.05, 1000 + i * 50));
  const w = P.chaseCheck(slide, '2026-12-03', 0.5);
  assert.equal(w.verdict, 'weak'); assert(w.last < w.vwap); assert.equal(w.waitAt, null);
  // not enough of today's bars, or no ATR: no label
  assert.equal(P.chaseCheck(prev, '2026-12-03', 0.5), null); assert.equal(P.chaseCheck(run, '2026-12-03', null), null);
  ok();
}
{ // suggested levels: screen movers, write levels in the user's format, read them back
  const rows = [
    { symbol: 'AAA', open: 1.0, high: 1.6, low: 0.95, close: 1.55, volume: 5e6, change_ratio: 0.55 },   // strong close, big trade
    { symbol: 'BBB', open: 2.0, high: 3.0, low: 1.9, close: 2.0, volume: 5e6, change_ratio: 0.12 },     // faded to the low
    { symbol: 'CCC', open: 5.0, high: 5.6, low: 4.9, close: 5.5, volume: 1e5, change_ratio: 0.11 },     // too little trading
    { symbol: 'DDD', open: 30, high: 34, low: 29, close: 33.8, volume: 5e6, change_ratio: 0.15 },       // over $20
    { symbol: 'EEE', open: 4.0, high: 4.4, low: 3.9, close: 4.35, volume: 2e6, change_ratio: 0.03 },    // up too little
    { symbol: 'AAA', open: 1, high: 1, low: 1, close: 1, volume: 1, change_ratio: 1 },                   // duplicate row
  ];
  const s = P.screenMovers(rows);
  assert.deepEqual(s.map(r => r.sym), ['AAA']); near(s[0].pos, 0.6 / 0.65, 1e-9);
  // 40 quiet days around 1.00, a higher swing high at 1.90 twenty days back, then today's breakout bar
  const b = []; for (let i = 0; i < 40; i++) b.push({ t: i * 864e5, d: 'd' + String(i).padStart(2, '0'), o: 1, h: i === 20 ? 1.9 : 1.05, l: 0.95, c: 1, v: 1e6 });
  b.push({ t: 40 * 864e5, d: 'd40', o: 1.0, h: 1.6, l: 0.95, c: 1.55, v: 5e6 });
  const lv = P.suggestLevels(b);
  assert.equal(lv.brk, 1.6); assert.equal(lv.res[0], 1.6);
  assert(lv.sup.length === 3 && lv.sup.every(v => v < 1.55) && lv.sup[0] > lv.sup[1] && lv.sup[1] > lv.sup[2], 'three supports under the close, highest first');
  assert(lv.tgt[0] > lv.brk && lv.tgt[1] > lv.tgt[0] && lv.tgt[2] > lv.tgt[1], 'targets above the break, rising');
  for (let k = 1; k < 3; k++) assert(lv.sup[k - 1] - lv.sup[k] >= 0.25 * lv.atr - 1e-9, 'supports spaced 0.25 ATR');
  assert.equal(P.suggestLevels(b.slice(0, 10)), null);
  // a split-scarred history (prices thousands of times higher until recently): no negative or far-off levels
  const sc = []; for (let i = 0; i < 30; i++) { const p = i < 25 ? 5000 / (i + 1) : 2; sc.push({ t: i * 864e5, d: 's' + String(i).padStart(2, '0'), o: p, h: p * 1.05, l: p * 0.95, c: p, v: 1e6 }); }
  sc.push({ t: 30 * 864e5, d: 's30', o: 1.97, h: 2.15, l: 1.78, c: 2.04, v: 4e6 });
  const sl = P.suggestLevels(sc);
  assert(sl.sup.every(v => v > 0.3 * 2.04), 'supports stay above 30% of the price'); assert(sl.tgt[2] <= 2.15 + 2 * 0.35 * 2.04 + 0.01, 'targets within the ATR cap (to the cent)');
  // the text block parses back to the same levels (what the scan will read)
  const back = P.parseLevels('SUGGESTED WATCHLIST\n\n' + P.levelsText('AAA', lv, '+55%, risk high'))[0];
  assert.equal(back.sym, 'AAA'); assert.equal(back.ref, 1.55); assert.equal(back.brk, lv.brk);
  assert.deepEqual(back.pb, lv.pb); assert.deepEqual(back.sup, lv.sup); assert.deepEqual(back.tgt, lv.tgt);
  ok();
}
{ // the "SIX" list format without colons parses the same as the colon format
  const L = P.parseLevels('$TWG $3.55\nSUPPORT 3.35 / 3.10 / 2.85\nRESISTANCE 4.06 / 4.40\nBREAK & HOLD ABOVE 4.06\nPULLBACK ENTRY 3.35 / 3.10\nTARGET 1: $4.40\nTARGET 2: $4.65')[0];
  assert.deepEqual(L, { sym: 'TWG', ref: 3.55, brk: 4.06, pb: [3.35, 3.1], sup: [3.35, 3.1, 2.85], res: [4.06, 4.4], tgt: [4.4, 4.65] });
  ok();
}
{ // VWAP hold: a heavy close above the break that sits under the session VWAP is not "held"
  const lv = { sym: 'X', brk: 2, pb: [], sup: [1.5], res: [], tgt: [] }, bar = (t, o, h, l, c, v) => ({ t, o, h, l, c, v });
  // a huge early spike to 3 builds VWAP near 2.6; the later close at 2.1 is above the break but under VWAP
  const b = [bar(1, 2.5, 3, 2.4, 2.9, 1000), bar(2, 2.9, 2.9, 1.9, 1.95, 50), bar(3, 1.95, 2.15, 1.9, 2.1, 1000)];
  const e = P.levelState(b, lv).events.find(x => x.k === 'brk');
  assert.equal(e.state, 'above, under VWAP'); assert(e.vwap > 2.1);
  assert.equal(P.levelState(b, lv, { vwapHold: false }).events.find(x => x.k === 'brk').state, 'held');
  ok();
}
{ // premarket check: void under the floor, extended over the break, at entry near a pullback level
  const lv = P.parseLevels('$TWG $3.55\nSUPPORT 3.35 / 3.10 / 2.85\nBREAK & HOLD ABOVE 4.06\nPULLBACK ENTRY 3.35 / 3.10\nTARGET 1: $4.40')[0];
  const v = P.premarketCheck(lv, { last: 1.9, hi: 2.1, lo: 1.8, vol: 1e5 }, 1.7);
  assert.equal(v.status, 'void'); assert.equal(v.floor, 2.85); near(v.gap, 11.8, 0.05); near(v.refGap, -46.5, 0.05);
  assert.equal(P.premarketCheck(lv, { last: 4.2 }, 1.7).status, 'extended');
  const a = P.premarketCheck(lv, { last: 3.14 }, 1.7); assert.equal(a.status, 'at entry'); assert.equal(a.near, 3.1);
  assert.equal(P.premarketCheck(lv, { last: 3.7 }, 1.7).status, 'in range');
  assert.equal(P.premarketCheck(lv, null, 1.7).status, 'no extended-hours trades');
  ok();
}
{ // dilution flags: offering forms, proxy votes, fresh 6-K, split-scarred price, float above shares
  const f = [{ form_type: '424B4', date_filed: '2026-11-20' }, { form_type: '6-K', date_filed: '2026-12-04' }, { form_type: 'DEF 14A', date_filed: '2026-11-30' }, { form_type: 'S-1', date_filed: '2026-09-01' }];
  const r = P.dilutionFlags(f, { high52: 2636, low52: 1.2, shares: 3.76e6, float: 44.5e6 }, '2026-12-07');
  assert.equal(r.level, 'high');
  assert.deepEqual(r.flags.map(x => x.level), ['high', 'news', 'watch', 'high', 'watch']);
  assert.equal(P.dilutionFlags([], { high52: 10, low52: 8 }, '2026-12-07').level, 'none');
  assert.equal(P.dilutionFlags([{ form_type: '8-K', date_filed: '2026-11-01' }], {}, '2026-12-07').level, 'none', 'old 8-K is not news');
  ok();
}
{ // swing setups: base zone from the latest swing low, targets from swing levels, breakout trigger above the close
  const b = []; const add = (h, l, c, o) => b.push({ t: b.length * 864e5, d: 'd' + String(b.length).padStart(3, '0'), o: o ?? c, h, l, c, v: 1e6 });
  for (let k = 0; k < 20; k++) add(5.2, 4.8, 5);            // flat at 5 (ATR 0.4 after warm-up)
  add(6.0, 5.6, 5.8); add(5.6, 5.2, 5.4); add(5.4, 5.0, 5.2); add(5.2, 4.8, 5); // a swing high at 6.0
  add(4.6, 4.2, 4.4); add(4.2, 3.8, 4.0); add(3.8, 3.0, 3.6, 3.4); add(3.9, 3.5, 3.7); add(4.0, 3.6, 3.8); add(4.1, 3.7, 3.9); // swing low 3.0
  add(4.4, 4.0, 4.2); add(4.4, 4.0, 4.2);
  const r = P.swingSetups(b);
  near(r.base.lo, 3.0, 1e-9); assert(r.base.hi > 3.0 && r.base.hi <= 3.0 + 0.5 * r.atr + 1e-9, 'zone up to half an ATR');
  near(r.base.stop, 3.0 - 0.25 * r.atr, 1e-9);
  assert(r.base.targets.includes(6), 'the swing high is a target'); assert(r.base.targets.every((v, k, a) => k === 0 || v - a[k - 1] > r.atr), 'targets spaced by an ATR');
  assert(r.base.extended, '4.2 is well over 25% above the zone');
  assert(r.breakout && r.breakout.trigger > r.close + 0.25 * r.atr, 'trigger sits above the close'); near(r.breakout.stop, r.breakout.trigger - 0.25 * r.atr, 1e-9);
  assert.equal(P.swingSetups(b.slice(0, 10)), null);
  ok();
}
{ // float turnover (smaller of float and shares) and the day-2 follow-through of a setup 2 signal
  const tw = P.floatTurnover(69.9e6, 44.5e6, 3.76e6); near(tw.x, 18.6, 0.05); assert.equal(tw.flag, 'flipping');
  assert.equal(P.floatTurnover(2e6, 10e6, 12e6).flag, 'normal'); assert.equal(P.floatTurnover(4e6, 10e6).flag, 'heavy');
  assert.equal(P.floatTurnover(1e6, null, null), null);
  const b = []; const add = (h, l, c) => b.push({ t: b.length * 864e5, d: 'd' + String(b.length).padStart(3, '0'), o: c, h, l, c, v: 1e6 });
  for (let k = 0; k < 20; k++) add(5.2, 4.8, 5);
  add(6.0, 5.6, 5.8); add(5.6, 5.2, 5.4); add(5.4, 5.0, 5.2); add(5.2, 4.8, 5); add(5.1, 4.7, 4.9);
  const trig = P.swingSetups(b).breakout.trigger;
  add(trig + 0.5, 4.9, trig + 0.2);                          // yesterday: a close above the trigger
  const f = P.followThrough(b, trig + 0.1); assert.equal(f.state, 'holding'); near(f.trigger, trig, 1e-9);
  assert.equal(P.followThrough(b, trig - 0.1).state, 'failed');
  b[b.length - 1].c = trig - 0.1; assert.equal(P.followThrough(b, trig + 0.1), null, 'no signal yesterday');
  ok();
}
{ // opening-range rule: the holding bar cannot start before minHoldT
  const lv = { sym: 'X', brk: 2, pb: [], sup: [1.5], res: [], tgt: [] }, bar = (t, o, h, l, c, v) => ({ t, o, h, l, c, v });
  const b = [bar(1, 1.9, 2.1, 1.9, 2.05, 100), bar(2, 2.05, 2.1, 2.0, 2.08, 100)];
  assert.equal(P.levelState(b, lv).events.find(e => e.k === 'brk').state, 'held');
  assert.equal(P.levelState(b, lv, { minHoldT: 3 }).events.find(e => e.k === 'brk').state, 'above, volume light');
  ok();
}
{ // spread, exit plan and planned entries
  assert.deepEqual(P.spreadCheck({ bid: 1.00, ask: 1.02 }), { pct: 1.98, wide: true });
  assert.equal(P.spreadCheck({ bid: 10, ask: 10.05 }).wide, false);
  assert.equal(P.spreadCheck({ bid: 0, ask: 1 }), null);
  assert.deepEqual(P.exitPlan(1.17, 7, 0.12, [1.05, 1.24, 1.5]), { t1: 1.24, sellAtT1: 3, keep: 4, thenStop: 1.17, rAtT1: 0.58 });
  assert.equal(P.exitPlan(1.17, 0, 0.12, [1.24]), null);
  assert.equal(P.exitPlan(1.17, 1, 0.12, [1.24]).sellAtT1, 1);
  const lv = { sym: 'X', brk: 4.06, pb: [3.35, 3.10], sup: [3.35, 3.10, 2.85], res: [], tgt: [4.40, 4.65] };
  const e = P.entryPlans(lv, { account: 1000 }, 'in range');
  assert.deepEqual(e.map(x => [x.k, x.stop, x.shares]), [['brk', 3.35, 14], ['pb1', 3.10, 40], ['pb2', 2.85, 40]]);
  assert.deepEqual(e[1].exit, { t1: 4.40, sellAtT1: 20, keep: 20, thenStop: 3.35, rAtT1: 4.2 });
  assert.deepEqual(P.entryPlans(lv, { account: 1000 }, 'extended').map(x => x.k), ['pb1', 'pb2']);
  assert.equal(P.entryPlans(lv, { account: 1000 }, 'void').length, 0);
  ok();
}
{ // spike-and-fade, trade walk-forward, backtest and stats, and the pre-market catalyst flag
  const b = []; const add = (o, h, l, c) => b.push({ t: b.length * 864e5, d: 'd' + String(b.length).padStart(3, '0'), o, h, l, c, v: 1e6 });
  for (let k = 0; k < 20; k++) add(2.5, 2.6, 2.4, 2.5);       // ATR 0.2
  add(2.55, 4.4, 1.9, 2.0);                                   // spike to 4.4 (+76%) and fade to 2.0
  add(2.0, 2.2, 1.95, 2.1); add(2.1, 2.25, 2.0, 2.15);         // post-fade range: high 2.25, low 1.9
  const s = P.spikeFade(b);
  near(s.high, 4.4, 1e-9); near(s.base, 1.9, 1e-9); near(s.trigger, 2.25, 1e-9); assert.equal(s.daysAgo, 2);
  near(s.stop, 1.9 - 0.25 * s.atr, 1e-9);
  b[20].c = 4.0; assert.equal(P.spikeFade(b), null, 'a spike that kept its gains is not a fade'); b[20].c = 2.0;
  // swingTrade: stop first, gap through the stop fills at the open, a bar touching both is a loss
  const w = [{ o: 10, h: 10.5, l: 9.6, c: 10 }, { o: 10, h: 12.5, l: 9.9, c: 12 }];
  assert.deepEqual([P.swingTrade(w, 0, 10, 9.5, 12, 20, false).out, P.swingTrade(w, 0, 10, 9.5, 12, 20, false).R], ['t1', 4]);
  const g = [{ o: 10, h: 10.2, l: 9.8, c: 10 }, { o: 9, h: 9.2, l: 8.8, c: 9 }];
  near(P.swingTrade(g, 0, 10, 9.5, 12, 20, false).R, -2, 1e-9, 'gap under the stop fills at the open');
  const both = [{ o: 10, h: 12.5, l: 9.4, c: 10 }];
  assert.equal(P.swingTrade(both, 0, 10, 9.5, 12, 20, false).out, 'stop');
  assert.equal(P.swingTrade([{ o: 10.2, h: 12.5, l: 9.9, c: 10 }], 0, 10, 9.5, 12, 20, true).out, 'time', 'a limit fill bar cannot reach the target');
  // backtest on a rising series runs and every trade has a setup, an outcome and R
  const up = []; for (let k = 0; k < 300; k++) { const c = 5 + k * 0.02 + Math.sin(k / 3) * 0.6; up.push({ d: 'x' + String(k).padStart(3, '0'), o: c - 0.05, h: c + 0.3, l: c - 0.3, c, v: 1e6 + (k % 7) * 1e5 }); }
  const tr = P.swingBacktest(up, up);
  assert(tr.length > 5, 'some trades'); assert(tr.every(x => [1, 2, 3, 4].includes(x.setup) && ['t1', 'stop', 'time'].includes(x.out) && isFinite(x.R)));
  const st = P.swingStats(tr); assert.equal(st[1].all.n + st[2].all.n + st[3].all.n + st[4].all.n, tr.length);
  // catalyst: a 10%+ gap on real pre-market volume, a gap on thin volume, and a quiet open
  assert.equal(P.catalystCheck({ last: 3.09, vol: 714000 }, 2.0, { float: 5e6, shares: 6e6, avgVol: 1.5e6 }).flag, 'catalyst');
  assert.equal(P.catalystCheck({ last: 2.3, vol: 5000 }, 2.0, { float: 5e6, avgVol: 1.5e6 }).flag, 'gap, thin volume');
  assert.equal(P.catalystCheck({ last: 2.05, vol: 900000 }, 2.0, { float: 5e6, avgVol: 1.5e6 }).flag, 'quiet');
  assert.equal(P.catalystCheck({ last: 1.5, vol: 900000 }, 2.0, { float: 5e6 }).dir, 'down');
  assert.equal(P.catalystCheck(null, 2.0, {}), null);
  ok();
}
console.log('playbook tests passed:', n);
