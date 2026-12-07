// Shadow mode: simulate every logged setup as if it had been traded, without touching any broker.
// usage: node tools/shadow.js cfg.json
// cfg = { signalsDir, doneDir (existing "shadow" docs dumped from the DB, may be missing), barsMaps: [bars{N}.json ...],
//         histFiles: [Robinhood get_equity_historicals day files], today: "YYYY-MM-DD", outWrites, outState, slip (default 0.001) }
// Rules (fixed, mechanical):
//  - A setup is valid for the NEXT session only. If that session's high reaches the entry, it fills at max(open, entry)
//    (a gap above the entry fills at the open). Otherwise it is "missed".
//  - One shadow trade per symbol+setup at a time: a fill while the same symbol+setup is still open is "dup" (skipped).
//  - Exits, checked each session from the fill day on, stop first (conservative when both are hit the same day):
//      stop:   low <= stop  -> out at the stop (after the fill day: min(open, stop), so a gap down fills worse)
//      target: high >= target -> out at the target (after the fill day: max(open, target))
//      time:   after `hold` sessions (the fill day counts as 1) -> out at that session's close
//  - Costs: `slip` per side (0.1% default) taken off both the fill and the exit.
//  - R = (exit - fill) / (fill - stop), using net prices and the original stop.
// Closed trades are written once to the DB ("shadow" collection) and never changed; open, pending, missed and dup stay local.
const fs = require("fs"), path = require("path");
const cfgPath = path.resolve(process.argv[2]), cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
// relative paths in the config are read from the config file's own folder
const rel = p => (p == null ? p : path.resolve(path.dirname(cfgPath), p));
for (const k of ["signalsDir", "doneDir", "outWrites", "outState"]) cfg[k] = rel(cfg[k]);
for (const k of ["barsMaps", "histFiles"]) cfg[k] = (cfg[k] || []).map(rel);
const slip = cfg.slip == null ? 0.001 : cfg.slip, TODAY = cfg.today;
const r2 = x => (x == null || !isFinite(x) ? null : +x.toFixed(4));

// bars by symbol: {d,o,h,l,c}, sessions up to and including today
const bars = {};
const put = (s, arr) => { const m = {}; for (const b of bars[s] || []) m[b.d] = b; for (const b of arr) m[b.d] = b; bars[s] = Object.keys(m).sort().map(k => m[k]).filter(b => b.d <= TODAY); };
for (const f of cfg.barsMaps || []) { const o = JSON.parse(fs.readFileSync(f, "utf8")); for (const s in o) put(s, o[s].map(b => ({ d: b.d, o: b.o, h: b.h, l: b.l, c: b.c }))); }
for (const f of cfg.histFiles || []) {
  const r = JSON.parse(fs.readFileSync(f, "utf8")).data.results;
  for (const x of r) put(x.symbol, x.bars.filter(b => !b.interpolated && b.begins_at.slice(0, 10) < "9").map(b => ({ d: b.begins_at.slice(0, 10), o: +b.open_price, h: +b.high_price, l: +b.low_price, c: +b.close_price })));
}

const readDir = d => (d && fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith(".json")).map(f => ({ id: path.basename(f, ".json"), data: JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) })) : []);
const sigs = readDir(cfg.signalsDir).map(x => Object.assign({ id: x.id }, x.data.data || x.data)).sort((a, b) => (a.date + a.id < b.date + b.id ? -1 : 1));
const done = {}; for (const x of readDir(cfg.doneDir)) done[x.id] = x.data.data || x.data;

const openUntil = {}; // sym|setup -> last session the trade is held (or "9999" while open)
const trades = [], missingSyms = new Set();
for (const s of sigs) {
  const t = { sym: s.sym, setup: s.setup, sigDate: s.date, gate: s.gate, source: s.source, entry: s.entry, stop: s.stop, target: s.target, hold: s.hold || 10 };
  const b = bars[s.sym];
  if (!b || !b.length) { missingSyms.add(s.sym); trades.push(Object.assign(t, { id: s.id, status: "no data" })); continue; }
  const k = b.findIndex(x => x.d > s.date);
  if (k < 0) { trades.push(Object.assign(t, { id: s.id, status: "pending" })); continue; }
  const day = b[k], key = s.sym + "|" + s.setup;
  if (!(day.h >= s.entry)) { trades.push(Object.assign(t, { id: s.id, status: "missed", day: day.d })); continue; }
  if (openUntil[key] && openUntil[key] >= day.d) { trades.push(Object.assign(t, { id: s.id, status: "dup", day: day.d })); continue; }
  const fillRaw = Math.max(day.o, s.entry), fill = fillRaw * (1 + slip);
  let exitRaw = null, reason = null, j = k;
  for (; j < b.length; j++) {
    const x = b[j], first = j === k;
    if (x.l <= s.stop) { exitRaw = first ? Math.min(fillRaw, s.stop) : Math.min(x.o, s.stop); reason = "stop"; break; }
    if (s.target != null && x.h >= s.target) { exitRaw = first ? Math.max(fillRaw, s.target) : Math.max(x.o, s.target); reason = "target"; break; }
    if (j - k + 1 >= t.hold) { exitRaw = x.c; reason = "time"; break; }
  }
  const risk = fill - s.stop;
  if (exitRaw == null) {
    const last = b[b.length - 1], mark = last.c * (1 - slip);
    openUntil[key] = "9999";
    trades.push(Object.assign(t, { id: s.id, status: "open", fillDate: day.d, fill: r2(fill), mark: r2(last.c), days: b.length - k, R: r2((mark - fill) / risk) }));
  } else {
    const exit = exitRaw * (1 - slip);
    openUntil[key] = b[j].d;
    trades.push(Object.assign(t, { id: s.id, status: "closed", fillDate: day.d, fill: r2(fill), exitDate: b[j].d, exit: r2(exit), reason, days: j - k + 1, R: r2((exit - fill) / risk), pct: r2((exit / fill - 1) * 100) }));
  }
}

// DB writes: closed trades not already stored (create only; never update)
const final = trades.filter(t => t.status === "closed");
const writes = final.filter(t => !done[t.id]).map(t => { const d = Object.assign({}, t); delete d.id; d.updated = cfg.now || null; const f = path.join(path.dirname(cfg.outWrites), "docs", t.id + ".json"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); return { op: "set", collection: "shadow", doc_id: t.id, file_path: path.resolve(f) }; });
fs.writeFileSync(cfg.outWrites, JSON.stringify(writes));

// scorecard
const book = (arr) => { const c = arr.filter(t => t.status === "closed"), w = c.filter(t => t.R > 0), sum = c.reduce((a, t) => a + t.R, 0);
  return { closed: c.length, wins: w.length, winRate: c.length ? Math.round(w.length / c.length * 100) : null, avgR: c.length ? r2(sum / c.length) : null, totalR: r2(sum),
    open: arr.filter(t => t.status === "open").length, openR: r2(arr.filter(t => t.status === "open").reduce((a, t) => a + t.R, 0)), missed: arr.filter(t => t.status === "missed").length }; };
const gated = trades.filter(t => t.gate === "go" || t.gate === "half");
const bySetup = {}; for (const t of trades) (bySetup[t.setup] = bySetup[t.setup] || []).push(t);
const state = { today: TODAY, all: book(trades), gated: book(gated), bySetup: Object.fromEntries(Object.entries(bySetup).map(([k, v]) => [k, book(v)])),
  open: trades.filter(t => t.status === "open").map(t => ({ id: t.id, fill: t.fill, fillDate: t.fillDate, stop: t.stop, target: t.target, mark: t.mark, R: t.R, days: t.days, hold: t.hold })),
  closedToday: trades.filter(t => t.status === "closed" && t.exitDate === TODAY).map(t => ({ id: t.id, reason: t.reason, R: t.R })),
  filledToday: trades.filter(t => t.fillDate === TODAY && t.status !== "dup").map(t => t.id),
  pending: trades.filter(t => t.status === "pending").length, dup: trades.filter(t => t.status === "dup").length,
  missingSyms: [...missingSyms], newWrites: writes.length,
  stale: [...new Set(trades.filter(t => t.status === "open" || t.status === "pending").map(t => t.sym))].filter(s => bars[s] && bars[s].length && bars[s][bars[s].length - 1].d < TODAY) };
fs.writeFileSync(cfg.outState, JSON.stringify(state, null, 1));
console.log(JSON.stringify(state));
