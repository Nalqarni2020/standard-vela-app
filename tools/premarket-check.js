/* Premarket / evening check (read-only): grades each stock's plan against extended-hours trading and flags
   dilution risk. Uses playbook-core premarketCheck and dilutionFlags.
   session "pre" (default): today's pre-market bars, compared with the last regular close (before the open).
   session "post": today's after-hours bars, compared with today's regular close (the evening check).
   usage: node tools/premarket-check.js config.json
   config: { today: "YYYY-MM-DD" (New York),
             levelsText, suggestText (optional): the user's plan and the desk's suggested list, as the scan reads them,
             preFiles: [raw Robinhood get_equity_historicals files, interval "5minute", bounds "extended", today],
             prevClose: {SYM: last regular close} or a file path to that JSON,
             filings: {SYM: [{form_type, date_filed}]} or a file path (from get_sec_filing_index, last 30 days),
             fund: {SYM: {high52, low52, shares, float, avgVol}} or a file path, or fundFiles: [raw get_equity_fundamentals files],
             session: "pre" | "post", extraSymbols: [held stocks with no plan: reported by their move only, status "no plan"],
             quotes: {SYM: {bid, ask}} or a file path (extended-hours quotes; spreads before the open are usually wider),
             account: account value for share counts (1% risk per trade, at most 25% of the account in one stock) }
   Relative paths are read from the config's folder. Output: { today, rows: [{sym, suggested, status, last, gap, ..., dilution,
   catalyst: {gapPct, xAvg, xFloat, dir, flag: "catalyst" | "gap, thin volume" | "quiet"}}] } */
const path = require('path'), fs = require('fs');
globalThis.Engine = require(path.join(__dirname, '../web/engine.js'));
const P = require(path.join(__dirname, '../web/apps/playbook-core.js'));
const cfgPath = process.argv[2], dir = path.dirname(path.resolve(cfgPath));
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')), TODAY = cfg.today;
const rd = f => JSON.parse(fs.readFileSync(path.resolve(dir, f), 'utf8'));
const obj = v => (typeof v === 'string' ? rd(v) : v || {});
const results = f => { const j = rd(f); return (j.data && j.data.results) || j.results || []; };

const mine = P.parseLevels(cfg.levelsText || ''), mineSyms = new Set(mine.map(l => l.sym));
const sugg = P.parseLevels(cfg.suggestText || '').filter(l => !mineSyms.has(l.sym)).map(l => Object.assign(l, { suggested: true }));

// today's pre-market bars only (before 9:30 New York)
const SESSION = cfg.session === 'post' ? 'post' : 'pre';
const inSession = x => x.session ? x.session === SESSION : SESSION === 'pre' ? Engine.ny(Date.parse(x.begins_at)).min < 570 : Engine.ny(Date.parse(x.begins_at)).min >= 960;
const pre = {};
for (const f of cfg.preFiles || cfg.barFiles || []) for (const r of results(f)) {
  const b = Engine.parseBars((r.bars || []).filter(x => !x.interpolated && inSession(x)))
    .filter(x => Engine.ny(x.t).date === TODAY);
  if (b.length) pre[r.symbol] = { last: b[b.length - 1].c, hi: Math.max(...b.map(x => x.h)), lo: Math.min(...b.map(x => x.l)), vol: b.reduce((s, x) => s + x.v, 0) };
}
const prevClose = obj(cfg.prevClose), filings = obj(cfg.filings);
const fund = obj(cfg.fund), quotes = obj(cfg.quotes);
for (const f of cfg.fundFiles || []) for (const r of results(f)) if (!fund[r.symbol])
  fund[r.symbol] = { high52: +r.high_52_weeks, low52: +r.low_52_weeks, shares: +r.shares_outstanding, float: +r.float, avgVol: +r.average_volume_2_weeks || +r.average_volume || null };

const planSyms = new Set([...mine, ...sugg].map(l => l.sym));
const extra = (cfg.extraSymbols || []).filter(s => !planSyms.has(s)).map(s => ({ sym: s, ref: null, brk: null, pb: [], sup: [], res: [], tgt: [], held: true }));
const rows = [...mine, ...sugg, ...extra].map(lv => Object.assign(P.premarketCheck(lv, pre[lv.sym], +prevClose[lv.sym]),
  lv.held && pre[lv.sym] ? { status: 'no plan' } : {},
  { suggested: !!lv.suggested, held: !!lv.held, dilution: P.dilutionFlags(filings[lv.sym] || [], fund[lv.sym] || {}, TODAY),
    spread: P.spreadCheck(quotes[lv.sym]), catalyst: P.catalystCheck(pre[lv.sym], +prevClose[lv.sym], fund[lv.sym]) }));
// planned entries with stop, shares and exit plan (sizes assume a full-size day: the market gate at the open can cut them)
for (const r of rows) { const lv = [...mine, ...sugg].find(l => l.sym === r.sym); r.entries = lv ? P.entryPlans(lv, { account: +cfg.account || 0 }, r.status) : []; }
console.log(JSON.stringify({ today: TODAY, session: SESSION, rows }, null, 1));
