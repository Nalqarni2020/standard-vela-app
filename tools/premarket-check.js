/* Premarket check (read-only): before the open, grades each stock's plan against its pre-market trading and flags
   dilution risk. Uses playbook-core premarketCheck and dilutionFlags.
   usage: node tools/premarket-check.js config.json
   config: { today: "YYYY-MM-DD" (New York),
             levelsText, suggestText (optional): the user's plan and the desk's suggested list, as the scan reads them,
             preFiles: [raw Robinhood get_equity_historicals files, interval "5minute", bounds "extended", today],
             prevClose: {SYM: last regular close} or a file path to that JSON,
             filings: {SYM: [{form_type, date_filed}]} or a file path (from get_sec_filing_index, last 30 days),
             fund: {SYM: {high52, low52, shares, float}} or a file path, or fundFiles: [raw get_equity_fundamentals files] }
   Relative paths are read from the config's folder. Output: { today, rows: [{sym, suggested, status, last, gap, ..., dilution}] } */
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
const pre = {};
for (const f of cfg.preFiles || []) for (const r of results(f)) {
  const b = Engine.parseBars((r.bars || []).filter(x => !x.interpolated && (x.session === 'pre' || (!x.session && Engine.ny(Date.parse(x.begins_at)).min < 570))))
    .filter(x => Engine.ny(x.t).date === TODAY);
  if (b.length) pre[r.symbol] = { last: b[b.length - 1].c, hi: Math.max(...b.map(x => x.h)), lo: Math.min(...b.map(x => x.l)), vol: b.reduce((s, x) => s + x.v, 0) };
}
const prevClose = obj(cfg.prevClose), filings = obj(cfg.filings);
const fund = obj(cfg.fund);
for (const f of cfg.fundFiles || []) for (const r of results(f)) if (!fund[r.symbol])
  fund[r.symbol] = { high52: +r.high_52_weeks, low52: +r.low_52_weeks, shares: +r.shares_outstanding, float: +r.float };

const rows = [...mine, ...sugg].map(lv => Object.assign(P.premarketCheck(lv, pre[lv.sym], +prevClose[lv.sym]),
  { suggested: !!lv.suggested, dilution: P.dilutionFlags(filings[lv.sym] || [], fund[lv.sym] || {}, TODAY) }));
console.log(JSON.stringify({ today: TODAY, rows }, null, 1));
