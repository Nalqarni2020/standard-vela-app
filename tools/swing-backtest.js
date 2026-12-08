#!/usr/bin/env node
/* Swing setups backtest. Usage: node tools/swing-backtest.js daily.json [out.json]
   daily.json = {SYM: [[date, open, high, low, close, volume], ...]} oldest first (split-adjusted), SPY included for the
   market tag. Prints win rate (target 1 before the stop) and average R per setup and tag; writes the stats to out.json. */
const fs = require("fs"), path = require("path");
globalThis.Engine = require(path.join(__dirname, "../web/engine.js"));
const P = require(path.join(__dirname, "../web/apps/playbook-core.js"));
const [, , inFile, outFile] = process.argv;
if (!inFile) { console.error("usage: swing-backtest.js daily.json [out.json]"); process.exit(1); }
const raw = JSON.parse(fs.readFileSync(inFile, "utf8"));
const conv = a => a.map(x => ({ d: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] }));
const spy = raw.SPY ? conv(raw.SPY) : [];
let trades = [];
for (const sym of Object.keys(raw)) {
  if (sym === "SPY") continue;
  const b = conv(raw[sym]);
  // skip bars with absurd one-day jumps from bad split data (over 20x)
  if (b.some((x, i) => i && (x.c / b[i - 1].c > 20 || b[i - 1].c / x.c > 20))) { console.error("skip " + sym + " (bad split data)"); continue; }
  trades = trades.concat(P.swingBacktest(b, spy).map(t => Object.assign({ sym }, t)));
}
const st = P.swingStats(trades), years = {};
for (const t of trades) { const y = t.date.slice(0, 4), k = t.setup + ":" + y; (years[k] = years[k] || []).push(t); }
const byYear = {}; for (const k of Object.keys(years)) byYear[k] = P.swingStats(years[k])[k.split(":")[0]].all;
const name = { 1: "Setup 1 base bounce", 2: "Setup 2 breakout (next open)", 3: "Spike retest", 4: "Setup 2 confirmed (day-2 close)" };
const pct = v => v == null ? "—" : (v * 100).toFixed(0) + "%", f = v => v == null ? "—" : v.toFixed(2);
for (const s of [1, 2, 3, 4]) {
  console.log("\n" + name[s]);
  for (const [k, v] of Object.entries(st[s])) if (v.n) console.log("  " + k.padEnd(8) + " n=" + String(v.n).padStart(5) + "  T1 " + pct(v.win).padStart(4) + "  stop " + pct(v.stop).padStart(4) + "  time " + pct(v.time).padStart(4) + "  avgR " + f(v.avgR).padStart(6) + "  medR " + f(v.medR).padStart(6) + "  avg% " + (v.avgRet * 100).toFixed(1).padStart(5) + "  bars " + v.bars.toFixed(1));
  console.log("  by year: " + Object.keys(byYear).filter(k => k.startsWith(s + ":")).sort().map(k => k.slice(2) + " " + byYear[k].n + "/" + pct(byYear[k].win) + "/" + f(byYear[k].avgR) + "R").join("  "));
}
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ made: new Date().toISOString(), symbols: Object.keys(raw).length - 1, trades: trades.length, stats: st, byYear }, null, 1));
