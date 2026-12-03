/* Suggested levels (read-only): a next-day day-trading plan, in the user's own pasted format, for strong movers the
   user did not list. Run after the close.
   usage: node tools/suggest-levels.js config.json
   config: { today, rows: "file" (JSON array of mover rows: Webull gainers / most-active fields symbol, open, high, low,
             close|price, volume, change_ratio), dailyFiles: [raw Robinhood day-bar files], risk: optional "file" of
             { SYM: { fund, filings, splits } } for the small-cap risk check, exclude: [symbols already on the user's list],
             max: 5, screen: { minPx, maxPx, minChg, closePos, minDollar } }
   prints { picks: [{sym, ref, chg, closePos, dollar, risk, levels}], text } — text is ready to save as the suggested list. */
const path = require('path'), fs = require('fs');
globalThis.Engine = require(path.join(__dirname, '../web/engine.js'));
const E = Engine, P = require(path.join(__dirname, '../web/apps/playbook-core.js'));
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), TODAY = cfg.today;
const base = path.dirname(path.resolve(process.argv[2])), read = f => JSON.parse(fs.readFileSync(path.resolve(base, f), 'utf8'));   // relative paths: from the config's folder
const rows = read(cfg.rows), exclude = new Set(cfg.exclude || []), risk = cfg.risk ? read(cfg.risk) : {};
const daily = {};
for (const f of cfg.dailyFiles || []) for (const r of read(f).data.results) if (!daily[r.symbol]) daily[r.symbol] = E.parseBars((r.bars || []).filter(z => !z.interpolated));
const cands = P.screenMovers(rows.filter(r => !exclude.has(r.symbol)), Object.assign({ max: (cfg.max || 5) * 3 }, cfg.screen || {}));
const picks = [], skipped = [];
for (const m of cands) {
  if (picks.length >= (cfg.max || 5)) break;
  let b = (daily[m.sym] || []).filter(x => x.d < TODAY);
  b = b.concat([{ t: Date.parse(TODAY + 'T00:00:00Z'), d: TODAY, o: m.o, h: m.h, l: m.l, c: m.c, v: m.v }]);   // today's bar from the mover row
  const lv = P.suggestLevels(b);
  if (!lv) { skipped.push({ sym: m.sym, why: (daily[m.sym] || []).length ? 'not enough history' : 'no daily bars' }); continue; }
  const rk = risk[m.sym] ? P.smallCapRisk(risk[m.sym].fund, risk[m.sym].filings, risk[m.sym].splits, Date.parse(TODAY + 'T21:00:00Z')) : null;
  // a 52-week high 50x the price almost always means big reverse splits (repeated dilution): treat as high risk
  const f = risk[m.sym] && risk[m.sym].fund, hiX = f && +f.high_52_weeks / m.c;
  if (rk && hiX > 50) { rk.flags.push({ k: 'rsplit', high: true, text: `52-week high is ${Math.round(hiX)}x today's price: likely big reverse splits` }); rk.level = 'high'; }
  picks.push({ sym: m.sym, ref: m.c, chg: +(m.chg * 100).toFixed(1), closePos: +m.pos.toFixed(2), dollar: Math.round(m.dollar), risk: rk && rk.level, flags: rk ? rk.flags.map(f => f.text) : [], levels: lv });
}
const head = `SUGGESTED WATCHLIST ${TODAY} (made by the desk, not by you: up ${Math.round((cfg.screen && cfg.screen.minChg || 0.1) * 100)}%+, closed near the high, heavy trading)`;
const text = [head, ...picks.map(p => P.levelsText(p.sym, p.levels, `+${p.chg}%` + (p.risk ? `, risk ${p.risk}` : '')))].join('\n\n') + '\n';
console.log(JSON.stringify({ today: TODAY, picks, skipped, text }, null, 1));
