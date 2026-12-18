import { XLSX } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCountyReport, cleanReport, loadReport, saveReport, reportHeat, reportSummary, periodLabel, pctText, changeBands,
  extremeOf, DOWN_PALETTE, UP_PALETTE, NO_CHANGE_COLOR, EXTREME_DOWN_COLOR, EXTREME_UP_COLOR,
} from '../src/modules/countyReport.js';
import { HEAT_ZERO_COLOR, loadHeatMode, saveHeatMode } from '../src/modules/heatmap.js';

// Same layout as the supplier's "Counties MI.xlsx" (made-up numbers): a Report
// sheet with a Total row, a Filters sheet with the period, a third sheet.
function reportWorkbook(rows, { period = 'Month to Date<br>From: 12/1/2025 To: 12/17/2025<br>From: 12/1/2026 To: 12/17/2026', sheet = 'Report' } = {}) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['County', 'Cases 2025', 'Cases 2026', 'Cases Δ', 'Cases % Δ'], ...rows]), sheet);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Filter', 'Value'], ['Report Created Time', '12/18/2026 14:57:05'], ['Period', period], ['Supplier', 'Acme Wines'],
  ]), 'Filters');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Table Name'], ['Counties']]), 'Data Connections');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return buf instanceof ArrayBuffer ? buf : new Uint8Array(buf).buffer;
}

const ROWS = [
  ['Total', 1630.5, 1210.25, -420.25, -0.2577],
  ['Ingham', 100, 150.5, 50.5, 0.505],
  ['Kent', 400, 300, -100, -0.25],
  ['Houghton', 1000, 1.75, -998.25, -0.998],
  ['St. Clair', 30, 30, 0, 0],
  ['Luce', 0, 1, 1, 1],
  ['Wayne', 100.5, 727, 626.5, 6.23],
];

test('parses the county report layout, skips the Total row, reads the Filters sheet', () => {
  const { report, warnings } = parseCountyReport(reportWorkbook(ROWS), 'Counties MI.xlsx');
  assert.deepEqual(warnings, []);
  assert.equal(report.counties.length, 6);
  assert.equal(report.prevYear, '2025');
  assert.equal(report.curYear, '2026');
  assert.equal(report.supplier, 'Acme Wines');
  assert.equal(report.fileName, 'Counties MI.xlsx');
  assert.equal(report.period, 'Month to Date, 12/1/2025 to 12/17/2025 vs 12/1/2026 to 12/17/2026');
  assert.ok(Math.abs(report.totals.prev - 1630.5) < 1e-9);
  assert.ok(Math.abs(report.totals.cur - 1210.25) < 1e-9);
  assert.equal(report.missingCounties, 83 - 6);
  const stClair = report.counties.find((c) => c.county === 'St. Clair');
  assert.equal(stClair.key, 'saint clair');
});

test('a Total row that does not match the counties is reported', () => {
  const rows = ROWS.map((r) => (r[0] === 'Total' ? ['Total', 9999, 1210.25] : r));
  const { warnings } = parseCountyReport(reportWorkbook(rows));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Total row/);
});

test('non-counties are skipped and duplicates are added together, with notes', () => {
  const { report, warnings } = parseCountyReport(reportWorkbook([...ROWS, ['Narnia', 5, 5], ['Ingham', 1, 2], ['Kent', 'abc', 3]]));
  assert.equal(report.counties.find((c) => c.county === 'Ingham').cur, 152.5);
  assert.equal(report.counties.find((c) => c.county === 'Kent').cur, 300);
  // Narnia, the duplicate Ingham, the bad Kent row, and the Total row no longer adding up.
  assert.equal(warnings.length, 4);
  assert.ok(warnings.some((w) => /Total row/.test(w)));
});

test('a file that is not a county report is refused', () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Store Full Name', 'County', 'Bota Box'], ['A', 'Kent', 3]]), 'Sheet1');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  assert.throws(() => parseCountyReport(buf), /county sales report/);
});

test('the period label handles plain text and escaped breaks', () => {
  assert.equal(periodLabel('Year to Date&lt;br&gt;From: 1/1/2025 To: 6/30/2025&lt;br&gt;From: 1/1/2026 To: 6/30/2026'), 'Year to Date, 1/1/2025 to 6/30/2025 vs 1/1/2026 to 6/30/2026');
  assert.equal(periodLabel('Last month'), 'Last month');
  assert.equal(periodLabel(''), '');
});

test('percent change: growth from zero is "new", not +100%', () => {
  assert.equal(pctText(0, 1), 'new');
  assert.equal(pctText(0, 0), 'no change');
  assert.equal(pctText(4.166667, 17.25), '+314%');
  assert.equal(pctText(1342, 1.75), '-100%');
  assert.equal(pctText(445, 448.666667), '+0.8%');
});

test('change shading: hot for down, cool green for up, gray for none, extremes get their own band', () => {
  const { report } = parseCountyReport(reportWorkbook(ROWS));
  const heat = reportHeat(report, 'rep-chg');
  const color = (name) => heat.colorFor(heat.values.get(name).value);
  assert.equal(color('saint clair'), NO_CHANGE_COLOR);
  // Houghton -998 is more than twice Kent -100, Wayne +627 more than twice Ingham +50.5.
  assert.equal(color('houghton'), EXTREME_DOWN_COLOR);
  assert.equal(color('wayne'), EXTREME_UP_COLOR);
  assert.ok(DOWN_PALETTE.includes(color('kent')));
  assert.ok(UP_PALETTE.includes(color('luce')));
  assert.ok(UP_PALETTE.includes(color('ingham')));
  assert.notEqual(color('luce'), color('ingham'));
  // Legend runs from the extreme drop to the extreme gain with zero in the middle.
  const labels = heat.legend.map((l) => l.label);
  assert.equal(labels[0], '-998 (extreme)');
  assert.ok(labels.includes('0'));
  assert.equal(labels[labels.length - 1], '+627 (extreme)');
  assert.equal(heat.missingColor, HEAT_ZERO_COLOR);
});

test('extreme rule: only a value more than twice the next biggest on its side', () => {
  assert.equal(extremeOf([1340, 447, 329]), 1340);
  assert.equal(extremeOf([90.8, 89.3, 50]), null);
  assert.equal(extremeOf([10, 5]), null); // exactly twice is not extreme
  assert.equal(extremeOf([10, 10, 1]), null); // a tie at the top is not extreme
  assert.equal(extremeOf([10]), null); // nothing to compare against
});

test('change bands keep a single-sided list sane', () => {
  const b = changeBands([-5, -5, -3]);
  assert.equal(b.colorFor(-5), DOWN_PALETTE[2]);
  assert.equal(b.colorFor(-3), DOWN_PALETTE[0]);
  assert.equal(b.colorFor(3), NO_CHANGE_COLOR); // not in the list
  const x = changeBands([-50, -5, -3]);
  assert.equal(x.colorFor(-50), EXTREME_DOWN_COLOR);
  assert.equal(x.colorFor(-5), DOWN_PALETTE[2]);
});

test('case shading and tooltips for listed and unlisted counties', () => {
  const { report } = parseCountyReport(reportWorkbook(ROWS));
  const cur = reportHeat(report, 'rep-cur');
  assert.equal(cur.values.get('ingham').value, 150.5);
  assert.equal(reportHeat(report, 'rep-prev').values.get('ingham').value, 100);
  assert.equal(cur.tooltip('Ingham', cur.values.get('ingham')),
    '<strong>Ingham County</strong><br>2025: 100 cases<br>2026: 151 cases<br>Change: +50.5 (+51%)');
  assert.match(cur.tooltip('Luce', cur.values.get('luce')), /2026: 1 case<br>.*\(new\)/);
  assert.equal(cur.tooltip('Iron', undefined), '<strong>Iron County</strong><br>no sales in this report');
  assert.equal(cur.tooltip('<b>', undefined).includes('<b>'), false);
  assert.match(reportSummary(report), /^Acme Wines · Month to Date, .* · statewide 1,631 to 1,210 cases \(-26%\)$/);
});

test('report storage round trip, cleaning bad data, and report shade modes persist', () => {
  const { report } = parseCountyReport(reportWorkbook(ROWS));
  assert.equal(saveReport(report), true);
  assert.deepEqual(loadReport(), cleanReport(report));
  assert.equal(loadReport().counties.length, 6);
  localStorage.setItem('aa-county-report-v1', '{bad');
  assert.equal(loadReport(), null);
  assert.equal(cleanReport({ counties: [{ county: 'Narnia', prev: 1, cur: 2 }] }), null);
  assert.equal(cleanReport({ counties: [{ county: 'Kent', prev: 'x', cur: 2 }, { county: 'Kent', prev: 1, cur: 2 }] }).counties.length, 1);
  saveReport(null);
  assert.equal(loadReport(), null);
  saveHeatMode('rep-chg');
  assert.equal(loadHeatMode(), 'rep-chg');
  saveHeatMode('sold');
});
