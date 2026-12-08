/* Intraday READY scan (read-only). Builds today's partial bar from 5-minute bars, runs the desk's market gate
   and the 21-day EMA pullback setup (ema21), and grades accumulation on yesterday's completed bar.
   READY = ema21 setup + accumulation grade A + gate "go" or "half".
   usage: node tools/intraday-scan.js config.json
   config: { today, watchlist: [symbols, ema21 rule], market: [symbols, any setup + grade A, $1 to $20], dailyFiles: [raw Robinhood day-bar files] | dailyParsed: "map.json", fiveFiles: [raw 5-minute files],
             vixHistFile, vixNow, stateFile, skip: [symbols to leave out], account, alertLog: optional JSON-lines file of new alerts,
             suggestText: optional desk-suggested levels (tools/suggest-levels.js),
             floats: optional {SYM: {float, shares}} or a path to that JSON, for float turnover,
             quotes: optional {SYM: {bid, ask}} or a path to that JSON, for the spread check } */
const path = require('path'), fs = require('fs');
globalThis.Engine = require(path.join(__dirname, '../web/engine.js'));
const E = Engine, P = require(path.join(__dirname, '../web/apps/playbook-core.js'));
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), TODAY = cfg.today;
const raw = f => JSON.parse(fs.readFileSync(f, 'utf8')).data.results;
const bars = {};
if (cfg.dailyParsed) for (const [s, b] of Object.entries(JSON.parse(fs.readFileSync(cfg.dailyParsed, 'utf8')))) bars[s] = b.filter(x => x.d < TODAY);
for (const f of cfg.dailyFiles || []) for (const r of raw(f)) if (!bars[r.symbol]) bars[r.symbol] = E.parseBars((r.bars || []).filter(z => !z.interpolated)).filter(x => x.d < TODAY);
const five = (cfg.fiveFiles || []).flatMap(raw), live = {};
for (const s of Object.keys(bars)) {
  const f = five.find(x => x.symbol === s), fb = f ? f.bars.filter(x => !x.interpolated && x.begins_at.slice(0, 10) === TODAY) : [];
  if (fb.length < 1) continue;
  bars[s].push({ t: Date.parse(TODAY + 'T00:00:00Z'), d: TODAY, o: +fb[0].open_price, c: +fb[fb.length - 1].close_price, h: Math.max(...fb.map(x => +x.high_price)), l: Math.min(...fb.map(x => +x.low_price)), v: fb.reduce((a, x) => a + +x.volume, 0) });
  live[s] = { last: +fb[fb.length - 1].close_price, at: fb[fb.length - 1].begins_at };
}
const vix = raw(cfg.vixHistFile)[0].bars.filter(x => !x.interpolated && x.begins_at.slice(0, 10) < TODAY).map(x => ({ d: x.begins_at.slice(0, 10), c: +x.close_value }));
if (cfg.vixNow != null) vix.push({ d: TODAY, c: +cfg.vixNow });
const spy = bars.SPY, skip = new Set(['SPY', 'QQQ', ...(cfg.skip || [])]);
const syms = Object.keys(bars).filter(s => !skip.has(s) && live[s]);
const sets = syms.filter(s => bars[s].length >= 60).map(s => ({ sym: s, bars: bars[s], x: P.prep(bars[s]) }));
P.rsRankSeries(sets);
/* Groups: the watchlist uses the ema21-only rule; the market list ($1 to $20, most traded) uses any setup with grade A.
   cfg.market: symbols of the market list (optional). Breadth for the gate (share of names above their 50-day average)
   comes from the watchlist and the market list together: a short watchlist alone (under 10 names) left breadth out
   and lifted the gate a step. */
const mkt = new Set(cfg.market || []), watchSyms = new Set(cfg.watchlist ? cfg.watchlist : syms.filter(s => !mkt.has(s)));
const ok50 = sets.filter(z => (watchSyms.has(z.sym) || mkt.has(z.sym)) && z.x.s50[z.bars.length - 1] != null);
const pct50 = ok50.length >= 10 ? ok50.filter(z => z.bars[z.bars.length - 1].c > z.x.s50[z.bars.length - 1]).length / ok50.length : null;
const g = P.gate(spy, vix, pct50); if (cfg.testGate) g.verdict = cfg.testGate;   // testGate: tests only
const open = g.verdict === 'go' || g.verdict === 'half';
const LIQ = { watchlist: { minPrice: 5, minDollarVol: 5e6 }, market: { minPrice: cfg.mktMin ?? 1, minDollarVol: 5e6 } }, mktMax = cfg.mktMax ?? 20;
const ready = [], watch = [], thin = [];
for (const z of sets) {
  const b = z.bars, i = b.length - 1; if (b.length < 253) continue;
  const groups = []; if (watchSyms.has(z.sym)) groups.push('watchlist'); if (mkt.has(z.sym) && b[i].c <= mktMax) groups.push('market');
  let row = null;
  for (const grp of groups) {
    const liq = LIQ[grp]; if (!P.liquid(b, z.x, i, liq)) continue;
    const hits = P.setupsAt(b, z.x, i, liq).filter(h => grp === 'market' || h.id === 'ema21'); if (!hits.length) continue;
    const a = P.accumulation(b, i - 1);   // yesterday's completed bar: today's volume is still partial
    if (grp === 'market' && !(a && a.grade === 'A')) continue;   // market list: only grade-A setups are worth a line
    const h = grp === 'watchlist' ? hits[0] : hits.slice().sort((p, q) => (q.rr || 0) - (p.rr || 0))[0];
    const pl = P.sizePlan({ account: cfg.account || 0, riskPct: 0.01, mult: g.sizeMult, entry: h.entry, stop: h.stop, capPct: 0.25 });
    const r = { sym: z.sym, list: grp, setups: hits.map(q => q.id), last: live[z.sym].last, entry: +h.entry.toFixed(2), stop: +h.stop.toFixed(2), target: isFinite(h.target) ? +h.target.toFixed(2) : null,
      away: +((h.entry / live[z.sym].last - 1) * 100).toFixed(1), grade: a && a.grade, score: a && a.score, rs: z.x.rsr ? z.x.rsr[i] : null, shares: pl.shares };
    if (!row || (r.grade === 'A' && row.grade !== 'A')) row = r;
  }
  if (!row) { if (groups.length && groups.every(grp => !P.liquid(b, z.x, i, LIQ[grp]))) thin.push(z.sym); continue; }
  if (row.grade === 'A' && open) ready.push(row); else watch.push(Object.assign(row, { why: row.grade !== 'A' ? 'grade ' + row.grade : 'gate ' + g.verdict }));
}
ready.sort((p, q) => q.score - p.score); watch.sort((p, q) => (q.score || 0) - (p.score || 0));
/* Chase check (a label, never a rule): is the price stretched too far above VWAP / the 5-minute 9-EMA to buy now? */
const nowMs0 = cfg.nowMs || Date.now(), chaseMemo = {};
const chaseFor = s => {
  if (s in chaseMemo) return chaseMemo[s];
  const f = five.find(x => x.symbol === s), d = bars[s];
  const b5 = f ? E.parseBars(f.bars.filter(x => !x.interpolated)).filter(x => x.t + 300000 <= nowMs0) : [];
  const atrD = d && d.length > 15 ? P.prep(d).atr[d.length - 2] : null;   // yesterday's daily ATR(14)
  return (chaseMemo[s] = P.chaseCheck(b5, TODAY, atrD));
};
for (const r of [...ready, ...watch]) r.chase = chaseFor(r.sym);
let state = { date: TODAY, alerted: [] };
try { const s = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8')); if (s.date === TODAY) state = s; } catch (e) {}
const fresh = ready.filter(r => !state.alerted.includes(r.sym));
state.alerted.push(...fresh.map(r => r.sym));
/* Levels watch: cfg.levelsText is the user's pasted day-trading plan. Uses completed 5-minute bars only; any price. */
const nowMs = cfg.nowMs || Date.now(), alertable = e => (e.k === 'brk' && e.state === 'held') || (e.k.startsWith('pb') && e.state === 'held') || e.k === 'lost' || e.k.startsWith('tgt');
/* cfg.suggestText (optional): the desk's suggested list (tools/suggest-levels.js), watched beside the user's own;
   a symbol on both uses the user's levels. Its rows and alerts carry suggested: true. */
/* Opening range: the first 15 minutes (9:30 to 9:45 New York). No breakout counts from a bar inside it, and each
   entry says whether the price also clears the 15-minute high (orh). */
const orStart = (() => { const f = five.find(x => x.symbol === 'SPY'), b = f && f.bars.find(x => x.begins_at.slice(0, 10) === TODAY && !x.interpolated); return b ? Date.parse(b.begins_at) : null; })();
const orEnd = orStart != null ? orStart + 15 * 60000 : null;
const orHigh = sym => { const f = five.find(x => x.symbol === sym); if (!f || orEnd == null) return null;
  const b = f.bars.filter(x => !x.interpolated && Date.parse(x.begins_at) >= orStart && Date.parse(x.begins_at) < orEnd); return b.length ? Math.max(...b.map(x => +x.high_price)) : null; };
const mine = P.parseLevels(cfg.levelsText || ''), mineSyms = new Set(mine.map(l => l.sym));
const sugg = P.parseLevels(cfg.suggestText || '').filter(l => !mineSyms.has(l.sym)).map(l => Object.assign(l, { suggested: true }));
const levels = [...mine, ...sugg].map(lv => {
  const f = five.find(x => x.symbol === lv.sym);
  const b = f ? E.parseBars(f.bars.filter(x => !x.interpolated && x.begins_at.slice(0, 10) === TODAY)).filter(x => x.t + 300000 <= nowMs) : [];
  const st = P.levelState(b, lv, { minHoldT: orEnd }); return { sym: lv.sym, suggested: !!lv.suggested, brk: lv.brk, last: st.last, events: st.events, chase: chaseFor(lv.sym) };
});
/* Swing setups (tradingview/swing-setups.pine): worked out on completed daily bars, so today's plan stays fixed,
   then read against the live price. sw2 "above": trading above the setup 2 trigger (the signal is a daily CLOSE
   above it: confirm at the close); sw1 "in zone": back inside the setup 1 base zone; swStop "under": under the
   setup 1 stop. Each fires once a day per symbol. */
const swing = levels.map(l => {
  const d = (bars[l.sym] || []).filter(x => x.d < TODAY), r = d.length > 20 ? P.swingSetups(d) : null, px = l.last;
  if (!r || px == null) return { sym: l.sym, suggested: l.suggested, setups: r, last: px, events: [] };
  const ev = [];
  if (r.breakout && px > r.breakout.trigger) ev.push({ k: 'sw2', state: px > r.breakout.trigger + r.atr ? 'well above (over 1 ATR): chase risk' : 'day 1: above the trigger (needs a close above, then a hold tomorrow)', level: r.breakout.trigger, stop: r.breakout.stop });
  if (px >= r.base.lo && px <= r.base.hi) ev.push({ k: 'sw1', state: 'in the base zone', level: r.base.hi, stop: r.base.stop });
  if (px < r.base.stop) ev.push({ k: 'swStop', state: 'under the base stop', level: r.base.stop });
  return { sym: l.sym, suggested: l.suggested, last: px, events: ev, setups: { atr: +r.atr.toFixed(4),
    base: { lo: r.base.lo, hi: +r.base.hi.toFixed(4), stop: +r.base.stop.toFixed(4), targets: r.base.targets, extPct: +r.base.extPct.toFixed(1), extended: r.base.extended },
    breakout: r.breakout && { trigger: r.breakout.trigger, stop: +r.breakout.stop.toFixed(4), targets: r.breakout.targets } } };
});
state.levels = state.levels || [];
const newLevels = [];
for (const l of levels) for (const e of l.events.filter(alertable)) { const key = l.sym + '|' + e.k + '|' + e.state; if (!state.levels.includes(key)) { state.levels.push(key); newLevels.push(Object.assign({ sym: l.sym, suggested: l.suggested }, e)); } }
/* Float turnover, follow-through and risk sizing on every level and swing event.
   turnover: today's volume so far / the shares free to trade ("flipping" at 1x or more).
   ft: day 2 of a setup 2 signal (yesterday closed above its trigger): "holding" or "failed".
   size: shares for 1% account risk (times the gate's size multiplier, at most 25% of the account), buying at the
   last price with the event's stop; level events use the next plan level under the price as the stop. */
const floats = typeof cfg.floats === 'string' ? JSON.parse(fs.readFileSync(cfg.floats, 'utf8')) : (cfg.floats || {});
const volToday = sym => { const f = five.find(x => x.symbol === sym); return f ? f.bars.filter(x => !x.interpolated && x.begins_at.slice(0, 10) === TODAY).reduce((a, x) => a + +x.volume, 0) : null; };
const turnover = sym => { const fl = floats[sym] || {}, t = P.floatTurnover(volToday(sym), fl.float, fl.shares); return t && { x: +t.x.toFixed(2), flag: t.flag }; };
const size = (px, stop) => { if (!(px > 0) || !(stop > 0) || stop >= px) return null; const pl = P.sizePlan({ account: cfg.account || 0, riskPct: 0.01, mult: g.sizeMult, entry: px, stop, capPct: 0.25 });
  return { shares: pl.shares, stop: +stop.toFixed(4), riskPerShare: +(px - stop).toFixed(4), riskDollars: +(pl.riskDollars || 0).toFixed(2), limitedBy: pl.limitedBy }; };
/* Spread: (ask - bid) / midpoint from the latest quote; "wide" over 1% (a round trip costs the whole spread).
   Exit plan for every entry: at target 1 sell half, then move the stop on the rest to the entry price. */
const quotes = typeof cfg.quotes === 'string' ? JSON.parse(fs.readFileSync(cfg.quotes, 'utf8')) : (cfg.quotes || {});
const spread = sym => P.spreadCheck(quotes[sym]);
const exitPlan = (px, sz, targets) => sz ? P.exitPlan(px, sz.shares, sz.riskPerShare, targets) : null;
const entryExtras = (sym, px, e, targets) => { e.spread = spread(sym); const oh = orHigh(sym); e.orh = oh; e.aboveORH = oh != null && px != null ? px > oh : null;
  if (e.size) e.exit = exitPlan(px, e.size, targets); };
const planStop = (lv, px) => { const under = [...(lv.sup || []), ...(lv.pb || [])].filter(v => v < px).sort((a, b) => b - a); return under.length ? under[0] : null; };
const plans = new Map([...mine, ...sugg].map(l => [l.sym, l]));
/* Historical odds on every swing event, from tools/swing-backtest.js (5 years of daily bars): how often target 1 came
   before the stop, and the average result in R, for that setup and price band (under or over $5). cfg.swingStats =
   a stats file; default tools/swing-stats.json. */
const statsFile = cfg.swingStats || path.join(__dirname, 'swing-stats.json');
const swingStats = fs.existsSync(statsFile) ? JSON.parse(fs.readFileSync(statsFile, 'utf8')).stats : null;
const SETUP_OF = { sw1: 1, sw2: 2, sw2ft: 4, spk: 3 };
const odds = (k, px) => { const st = swingStats && swingStats[SETUP_OF[k]]; if (!st || px == null) return null;
  const v = st[px < 5 ? 'under5' : 'over5'] && st[px < 5 ? 'under5' : 'over5'].n >= 30 ? st[px < 5 ? 'under5' : 'over5'] : st.all;
  return v && v.n ? { n: v.n, t1: +(v.win * 100).toFixed(0), avgR: +v.avgR.toFixed(2), band: px < 5 ? 'under $5' : '$5+' } : null; };
for (const w of swing) {
  const d = (bars[w.sym] || []).filter(x => x.d < TODAY), ft = w.last != null ? P.followThrough(d, w.last) : null;
  w.turnover = turnover(w.sym); w.followThrough = ft;
  if (ft) w.events.push({ k: 'sw2ft', state: ft.state === 'holding' ? 'day 2 holding above the trigger (confirm at the close)' : 'day 2 failed: back under the trigger', level: ft.trigger, stop: ft.stop, ftState: ft.state });
  /* Spike retest: after a spike-and-fade day (the last 10 sessions), trading above the post-fade range high; the
     target is the spike high, the stop under the post-fade low. A daily close above the range high is the signal. */
  const sp = d.length > 20 ? P.spikeFade(d) : null;
  w.spike = sp && { date: sp.date, high: sp.high, runPct: +sp.runPct.toFixed(0), base: sp.base, stop: +sp.stop.toFixed(4), trigger: sp.trigger, daysAgo: sp.daysAgo };
  if (sp && sp.trigger != null && w.last != null && w.last > sp.trigger && w.last < sp.high)
    w.events.push({ k: 'spk', state: 'above the post-spike range high ' + sp.trigger + ' (target the spike high ' + sp.high + '; needs a close above)', level: sp.trigger, stop: +sp.stop.toFixed(4), target: sp.high });
  for (const e of w.events) { const o = odds(e.k, w.last); if (o) e.odds = o; }
  for (const e of w.events) if (e.k !== 'swStop' && !(e.k === 'sw2ft' && e.ftState === 'failed')) {
    e.size = size(w.last, e.stop);
    const s = w.setups || {}, prev = e.k === 'sw2ft' ? P.swingSetups((bars[w.sym] || []).filter(x => x.d < TODAY).slice(0, -1)) : null;
    const tg = e.k === 'spk' ? [e.target] : e.k === 'sw1' ? (s.base || {}).targets : e.k === 'sw2ft' ? ((prev && prev.breakout) || {}).targets : (s.breakout || {}).targets;
    entryExtras(w.sym, w.last, e, tg || []);
  }
}
for (const e of newLevels) { const l = levels.find(x => x.sym === e.sym), lv = plans.get(e.sym), px = l && l.last;
  e.turnover = turnover(e.sym); if ((e.k === 'brk' || e.k.startsWith('pb')) && lv && px != null) { e.size = size(px, planStop(lv, px)); entryExtras(e.sym, px, e, lv.tgt); } }
for (const l of levels) { l.turnover = turnover(l.sym); l.spread = spread(l.sym); l.orh = orHigh(l.sym); }
const newSwing = [];
for (const w of swing) for (const e of w.events) { const key = w.sym + '|' + e.k + (e.ftState ? '|' + e.ftState : ''); if (!state.levels.includes(key)) { state.levels.push(key); newSwing.push(Object.assign({ sym: w.sym, suggested: w.suggested }, e)); } }
if (cfg.stateFile) fs.writeFileSync(cfg.stateFile, JSON.stringify(state));
/* cfg.alertLog (optional): one JSON line per new alert with its chase label, to compare "ok" with "extended" later. */
if (cfg.alertLog) {
  const lab = c => c ? { verdict: c.verdict, pass: c.pass, extATR: c.extATR, rsi: c.rsi, waitAt: c.waitAt } : null, at = new Date(nowMs0).toISOString();
  const lines = [...fresh.map(r => ({ at, date: TODAY, sym: r.sym, kind: 'ready', setups: r.setups, list: r.list, px: r.last, entry: r.entry, stop: r.stop, target: r.target, chase: lab(r.chase) })),
    ...newLevels.map(e => { const l = levels.find(x => x.sym === e.sym); return { at, date: TODAY, sym: e.sym, suggested: !!e.suggested, kind: e.k, state: e.state, level: e.level, px: l && l.last, chase: lab(l && l.chase), turnover: e.turnover || null, shares: e.size ? e.size.shares : null, spread: e.spread || null, aboveORH: e.aboveORH ?? null }; }),
    ...newSwing.map(e => { const l = levels.find(x => x.sym === e.sym); return { at, date: TODAY, sym: e.sym, suggested: !!e.suggested, source: 'swing', kind: e.k, state: e.state, level: e.level, stop: e.stop, px: l && l.last, chase: lab(l && l.chase), turnover: (swing.find(w => w.sym === e.sym) || {}).turnover || null, shares: e.size ? e.size.shares : null, spread: e.spread || null, aboveORH: e.aboveORH ?? null }; })];
  if (lines.length) fs.appendFileSync(cfg.alertLog, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
}
const sb = spy[spy.length - 1], sp = spy[spy.length - 2];
console.log(JSON.stringify({ today: TODAY, asOf: live.SPY && live.SPY.at, gate: { verdict: g.verdict, score: g.score, sizeMult: +g.sizeMult.toFixed(2) }, vix: cfg.vixNow,
  spy: { last: sb.c, chg: +((sb.c / sp.c - 1) * 100).toFixed(2) }, ready, newReady: fresh.map(r => r.sym), watch, levels, newLevels, swing, newSwing, scanned: sets.length, thin: thin.length }, null, 1));
