/* Score the hourly scan's alert log (read-only): what each alert's price did afterwards, grouped by its chase label,
   by who set the levels (the user or the desk's suggested list) and by alert kind. The point is to learn whether the
   chase label and the suggested levels carry any information; small samples are flagged, not trusted.
   usage: node tools/score-alerts.js config.json
   config: { log: "alert-log.jsonl", dailyFiles: [raw Robinhood day-bar files covering the alert dates and 3 sessions after],
             minN: 20 }
   For each alert (price px at alert time on date d): sameDay = d's close / px - 1; next1, next3 = the close 1 and 3
   sessions later / px - 1; best = highest high from d to d+3 / px - 1; worst = lowest low / px - 1. */
const path = require('path'), fs = require('fs');
globalThis.Engine = require(path.join(__dirname, '../web/engine.js'));
const E = Engine;
const cfgPath = path.resolve(process.argv[2]), cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')), base = path.dirname(cfgPath);
const rd = f => fs.readFileSync(path.resolve(base, f), 'utf8');
const alerts = rd(cfg.log).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
const daily = {};
for (const f of cfg.dailyFiles || []) for (const r of JSON.parse(rd(f)).data.results) if (!daily[r.symbol]) daily[r.symbol] = E.parseBars((r.bars || []).filter(z => !z.interpolated));
const scored = [];
for (const a of alerts) {
  const b = daily[a.sym], px = +a.px; if (!b || !(px > 0)) continue;
  const i = b.findIndex(x => x.d === a.date); if (i < 0) continue;
  const at = k => (b[i + k] ? b[i + k].c / px - 1 : null), win = b.slice(i, i + 4);
  scored.push(Object.assign({}, a, { sameDay: at(0), next1: at(1), next3: at(3), best: Math.max(...win.map(x => x.h)) / px - 1, worst: Math.min(...win.map(x => x.l)) / px - 1, complete: !!b[i + 3] }));
}
const avg = v => { const x = v.filter(z => z != null); return x.length ? +(x.reduce((s, z) => s + z, 0) / x.length * 100).toFixed(2) : null; };
const med = v => { const x = v.filter(z => z != null).sort((p, q) => p - q); return x.length ? +(x[(x.length - 1) >> 1] * 100).toFixed(2) : null; };
const summ = rows => ({ n: rows.length, complete: rows.filter(r => r.complete).length, sameDay: avg(rows.map(r => r.sameDay)), next1: avg(rows.map(r => r.next1)),
  next3: avg(rows.map(r => r.next3)), next3Median: med(rows.map(r => r.next3)), best: avg(rows.map(r => r.best)), worst: avg(rows.map(r => r.worst)),
  upNext1: rows.filter(r => r.next1 != null).length ? +(rows.filter(r => r.next1 > 0).length / rows.filter(r => r.next1 != null).length * 100).toFixed(0) : null });
const group = key => { const g = {}; scored.forEach(r => { const k = key(r); (g[k] = g[k] || []).push(r); }); return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, summ(v)])); };
// entry-type alerts only for the label comparison: a pullback held, a break held, or READY (targets and losses are exits/warnings)
const entries = scored.filter(r => r.kind === 'ready' || r.kind === 'brk' || /^pb\d$/.test(r.kind));
const minN = cfg.minN || 20;
const byLabel = (() => { const g = {}; entries.forEach(r => { const k = r.chase ? r.chase.verdict : 'none'; (g[k] = g[k] || []).push(r); }); return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, summ(v)])); })();
const bySource = (() => { const g = {}; entries.forEach(r => { const k = r.suggested ? 'suggested' : 'yours'; (g[k] = g[k] || []).push(r); }); return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, summ(v)])); })();
const enough = Object.values(byLabel).every(s => s.n >= minN) && Object.keys(byLabel).length > 1;
console.log(JSON.stringify({ alerts: alerts.length, scored: scored.length, entries: entries.length, minN, enough,
  note: enough ? 'samples are large enough to compare (still noisy)' : `too few alerts per group to judge (need ${minN} each): treat as a log, not evidence`,
  byLabel, bySource, byKind: group(r => r.kind) }, null, 1));
