// score-alerts: groups logged alerts by chase label and source, and measures what the price did afterwards
const { test } = require('node:test'), assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
test('scores alerts by label and source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-'));
  const bars = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].map((d, i) => ({ begins_at: d + 'T00:00:00Z', open_price: '10', high_price: String(10 + i + 1), low_price: String(10 - 0.5), close_price: String(10 + i), volume: 1000 }));
  fs.writeFileSync(path.join(dir, 'd.json'), JSON.stringify({ data: { results: [{ symbol: 'AAA', bars }] } }));
  const log = [
    { date: '2026-11-02', sym: 'AAA', kind: 'brk', px: 10, chase: { verdict: 'ok' } },
    { date: '2026-11-02', sym: 'AAA', kind: 'pb1', px: 10, suggested: true, chase: { verdict: 'extended' } },
    { date: '2026-11-02', sym: 'AAA', kind: 'tgt1', px: 10, chase: { verdict: 'ok' } },        // not an entry: left out of byLabel
    { date: '2026-11-02', sym: 'ZZZ', kind: 'brk', px: 1 },                                     // no bars: not scored
  ];
  fs.writeFileSync(path.join(dir, 'log.jsonl'), log.map(x => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'cfg.json'), JSON.stringify({ log: 'log.jsonl', dailyFiles: ['d.json'], minN: 1 }));
  const o = JSON.parse(cp.execFileSync('node', [path.join(__dirname, '../tools/score-alerts.js'), path.join(dir, 'cfg.json')]).toString());
  assert.equal(o.alerts, 4); assert.equal(o.scored, 3); assert.equal(o.entries, 2);
  assert.equal(o.byLabel.ok.n, 1); assert.equal(o.byLabel.extended.n, 1);
  assert.equal(o.byLabel.ok.next1, 10); assert.equal(o.byLabel.ok.next3, 30); assert.equal(o.byLabel.ok.best, 40); assert.equal(o.byLabel.ok.worst, -5);
  assert.equal(o.bySource.suggested.n, 1); assert.equal(o.bySource.yours.n, 1); assert.equal(o.enough, true);
});
