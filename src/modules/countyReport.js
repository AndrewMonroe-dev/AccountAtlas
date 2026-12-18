// County sales report (2026-12-18): a supplier report with one row per county
// and cases for two periods (e.g. "Counties MI.xlsx": County, Cases 2025,
// Cases 2026, Cases change, Cases % change, plus a Total row and a Filters
// sheet naming the period). It has no accounts, so it shades the county map on
// its own, separate from the brand lists. Pure functions plus localStorage, no
// DOM and no Leaflet, so the parsing and the arithmetic can be tested alone.

import { normalizeCountyName, escapeHtml } from '../core/util.js?v=20261218b';
import { heatBands, formatAmount, HEAT_ZERO_COLOR } from './heatmap.js?v=20261218b';

const KEY = 'aa-county-report-v1';

export const REPORT_MODES = ['rep-cur', 'rep-prev', 'rep-chg'];

// The 83 Michigan counties, as normalizeCountyName keys, to catch a row that
// is not a county (a subtotal, a typo, another state).
const MI_COUNTIES = new Set([
  'Alcona', 'Alger', 'Allegan', 'Alpena', 'Antrim', 'Arenac', 'Baraga', 'Barry', 'Bay', 'Benzie', 'Berrien', 'Branch',
  'Calhoun', 'Cass', 'Charlevoix', 'Cheboygan', 'Chippewa', 'Clare', 'Clinton', 'Crawford', 'Delta', 'Dickinson', 'Eaton',
  'Emmet', 'Genesee', 'Gladwin', 'Gogebic', 'Grand Traverse', 'Gratiot', 'Hillsdale', 'Houghton', 'Huron', 'Ingham', 'Ionia',
  'Iosco', 'Iron', 'Isabella', 'Jackson', 'Kalamazoo', 'Kalkaska', 'Kent', 'Keweenaw', 'Lake', 'Lapeer', 'Leelanau', 'Lenawee',
  'Livingston', 'Luce', 'Mackinac', 'Macomb', 'Manistee', 'Marquette', 'Mason', 'Mecosta', 'Menominee', 'Midland', 'Missaukee',
  'Monroe', 'Montcalm', 'Montmorency', 'Muskegon', 'Newaygo', 'Oakland', 'Oceana', 'Ogemaw', 'Ontonagon', 'Osceola', 'Oscoda',
  'Otsego', 'Ottawa', 'Presque Isle', 'Roscommon', 'Saginaw', 'St. Clair', 'St. Joseph', 'Sanilac', 'Schoolcraft', 'Shiawassee',
  'Tuscola', 'Van Buren', 'Washtenaw', 'Wayne', 'Wexford',
].map(normalizeCountyName));

// Change in cases runs hot to cool as it gets better (Andrew, 2026-12-18):
// near-black for an extreme drop, dark red, orange, yellow for a small drop,
// gray for none, then light green, green, deep teal-green for the biggest
// gains. Each arm is listed palest first. Dark red and dark green are hard to
// tell apart for red-green colorblind readers, so the gain end leans teal and
// the hover text always carries the numbers.
export const DOWN_PALETTE = ['#f8d27a', '#f08a3e', '#b3200f'];
export const UP_PALETTE = ['#b9e3a3', '#4fae6e', '#157a6e'];
export const NO_CHANGE_COLOR = '#e6e6e6';
export const EXTREME_DOWN_COLOR = '#1c0f0f';
export const EXTREME_UP_COLOR = '#08332d';
// A county is "extreme" when its change is more than this many times the next
// biggest change on the same side (Houghton's -1,340 against Oakland's -447 in
// the December 2026 report). It gets its own band so the color shows its size.
export const EXTREME_RATIO = 2;

function cellText(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const cleaned = cellText(v).replace(/[$,\s]/g, '');
  if (cleaned === '' || cleaned === '-') return 0;
  const n = Number(cleaned.replace(/^\((.*)\)$/, '-$1'));
  return Number.isFinite(n) ? n : NaN;
}

// "Month to Date<br>From: 12/1/2025 To: 12/17/2025<br>From: ..." ->
// "Month to Date, 12/1/2025 to 12/17/2025 vs 12/1/2026 to 12/17/2026".
export function periodLabel(raw) {
  const text = cellText(raw).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (!text) return '';
  const parts = text.split(/<br\s*\/?>/i).map((p) => p.replace(/<[^>]*>/g, '').trim()).filter(Boolean);
  const ranges = parts
    .map((p) => p.match(/From:\s*(.+?)\s+To:\s*(.+)$/i))
    .filter(Boolean)
    .map((m) => `${m[1]} to ${m[2]}`);
  const names = parts.filter((p) => !/^From:/i.test(p));
  if (!ranges.length) return parts.join(', ');
  return [names.join(', '), ranges.join(' vs ')].filter(Boolean).join(', ');
}

// Finds the sheet and header row holding a "County" column and at least two
// "Cases <year>" columns. Prefers a sheet named Report.
function findTable(XLSXlib, wb) {
  const order = [...wb.SheetNames].sort((a, b) => (b.toLowerCase() === 'report') - (a.toLowerCase() === 'report'));
  for (const name of order) {
    const rows = XLSXlib.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });
    for (let r = 0; r < Math.min(rows.length, 15); r++) {
      const header = rows[r].map(cellText);
      const countyCol = header.findIndex((h) => h.toLowerCase() === 'county');
      if (countyCol < 0) continue;
      const yearCols = header
        .map((h, i) => {
          const m = h.match(/^cases\s+(\d{4})$/i);
          return m ? { col: i, year: m[1] } : null;
        })
        .filter(Boolean);
      if (yearCols.length >= 2) return { rows, headerRow: r, countyCol, yearCols };
    }
  }
  return null;
}

function filtersOf(XLSXlib, wb) {
  const name = wb.SheetNames.find((n) => n.toLowerCase() === 'filters');
  if (!name) return {};
  const out = {};
  XLSXlib.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' }).forEach((row) => {
    const k = cellText(row[0]).toLowerCase();
    if (k) out[k] = cellText(row[1]);
  });
  return out;
}

// workbookArrayBuffer: ArrayBuffer from a File. Uses the global XLSX (SheetJS).
// Returns { report, warnings }. Throws if the file is not this kind of report.
export function parseCountyReport(workbookArrayBuffer, fileName = '') {
  const wb = XLSX.read(workbookArrayBuffer, { type: 'array' });
  const table = findTable(XLSX, wb);
  if (!table) {
    throw new Error('This does not look like a county sales report. It needs a "County" column and two "Cases <year>" columns (for example Cases 2025 and Cases 2026).');
  }
  const { rows, headerRow, countyCol } = table;
  // The two latest years: the earlier one is "before", the later one "now".
  const yearCols = [...table.yearCols].sort((a, b) => a.year.localeCompare(b.year)).slice(-2);
  const [prevCol, curCol] = yearCols;
  const warnings = [];
  const byKey = new Map();
  let reportTotal = null;

  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    const county = cellText(row[countyCol]);
    if (!county) continue;
    const prev = toNumber(row[prevCol.col]);
    const cur = toNumber(row[curCol.col]);
    if (/^(grand\s+)?total$/i.test(county)) {
      reportTotal = { prev, cur };
      continue;
    }
    if (Number.isNaN(prev) || Number.isNaN(cur)) {
      warnings.push(`Row ${r + 1} (${county}): the cases are not numbers, skipped.`);
      continue;
    }
    const key = normalizeCountyName(county);
    if (!MI_COUNTIES.has(key)) {
      warnings.push(`Row ${r + 1}: "${county}" is not a Michigan county, skipped.`);
      continue;
    }
    const existing = byKey.get(key);
    if (existing) {
      existing.prev += prev;
      existing.cur += cur;
      warnings.push(`${county} appears more than once, its rows were added together.`);
    } else {
      byKey.set(key, { county, key, prev, cur });
    }
  }

  const counties = [...byKey.values()];
  if (!counties.length) throw new Error('The report has no county rows.');
  const totals = counties.reduce((t, c) => ({ prev: t.prev + c.prev, cur: t.cur + c.cur }), { prev: 0, cur: 0 });
  if (reportTotal && (Math.abs(reportTotal.prev - totals.prev) > 0.01 || Math.abs(reportTotal.cur - totals.cur) > 0.01)) {
    warnings.push(`The county rows add up to ${formatAmount(totals.prev)} and ${formatAmount(totals.cur)} cases, but the report's Total row says ${formatAmount(reportTotal.prev)} and ${formatAmount(reportTotal.cur)}.`);
  }
  const missing = MI_COUNTIES.size - counties.length;

  const filters = filtersOf(XLSX, wb);
  const report = {
    formatVersion: 1,
    fileName: String(fileName || ''),
    uploadedAt: new Date().toISOString(),
    prevYear: prevCol.year,
    curYear: curCol.year,
    period: periodLabel(filters.period),
    supplier: filters.supplier || '',
    createdTime: filters['report created time'] || '',
    totals,
    missingCounties: missing,
    counties,
  };
  return { report, warnings };
}

// Accepts only a well-formed report (from storage or a backup), cleaned.
export function cleanReport(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.counties)) return null;
  const counties = r.counties
    .filter((c) => c && typeof c.county === 'string' && Number.isFinite(c.prev) && Number.isFinite(c.cur))
    .map((c) => ({ county: c.county, key: normalizeCountyName(c.county), prev: c.prev, cur: c.cur }))
    .filter((c) => MI_COUNTIES.has(c.key));
  if (!counties.length) return null;
  const totals = counties.reduce((t, c) => ({ prev: t.prev + c.prev, cur: t.cur + c.cur }), { prev: 0, cur: 0 });
  const str = (v) => (typeof v === 'string' ? v : '');
  return {
    formatVersion: 1,
    fileName: str(r.fileName),
    uploadedAt: str(r.uploadedAt),
    prevYear: str(r.prevYear) || 'Before',
    curYear: str(r.curYear) || 'Now',
    period: str(r.period),
    supplier: str(r.supplier),
    createdTime: str(r.createdTime),
    totals,
    missingCounties: MI_COUNTIES.size - counties.length,
    counties,
  };
}

export function loadReport() {
  try {
    return cleanReport(JSON.parse(localStorage.getItem(KEY) || 'null'));
  } catch {
    return null;
  }
}

// Returns false if the browser refused to store it (storage blocked or full).
export function saveReport(report) {
  try {
    if (report) localStorage.setItem(KEY, JSON.stringify(report)); else localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}

export const REPORT_STORAGE_KEY = KEY;

// Percent change as text. Growth from zero has no percentage, so it reads "new".
export function pctText(prev, cur) {
  if (prev === 0) return cur > 0 ? 'new' : 'no change';
  const pct = ((cur - prev) / prev) * 100;
  const digits = Math.abs(pct) < 10 ? 1 : 0;
  const shown = Number(pct.toFixed(digits));
  return `${shown > 0 ? '+' : ''}${shown.toLocaleString('en-US')}%`;
}

export function signedAmount(n) {
  const s = formatAmount(n);
  return n > 0 ? `+${s}` : s;
}

// The one value on a side (sizes, all positive) that is more than
// EXTREME_RATIO times the next biggest, or null.
export function extremeOf(sizes) {
  // Duplicates kept: two counties tied at the top are not extreme, neither stands out.
  const sorted = [...sizes].sort((x, y) => y - x);
  return sorted.length >= 2 && sorted[0] > EXTREME_RATIO * sorted[1] ? sorted[0] : null;
}

// Splits change values into up to 3 bands per side, each band holding about
// the same number of counties, like the volume heatmap. Equal values share a
// band. A side's extreme value (see extremeOf) is taken out first and gets its
// own darkest band. Returns { colorFor(value), legend } with legend from most
// down to most up.
export function changeBands(values) {
  function arm(list, palette) {
    // Banded by rank among the distinct values, so ties can never pull two
    // different values into one band.
    const distinct = [...new Set(list)].sort((x, y) => x - y);
    const k = Math.min(palette.length, distinct.length);
    const band = new Map();
    distinct.forEach((v, i) => band.set(v, Math.min(k - 1, Math.floor((i * k) / distinct.length))));
    const colorOf = (b) => palette[k <= 1 ? palette.length - 1 : Math.round((b * (palette.length - 1)) / (k - 1))];
    const ranges = new Map();
    distinct.forEach((v) => {
      const b = band.get(v);
      const r = ranges.get(b) || { color: colorOf(b), min: v, max: v };
      r.min = Math.min(r.min, v);
      r.max = Math.max(r.max, v);
      ranges.set(b, r);
    });
    return { band, colorOf, ranges };
  }
  // Up: smallest growth is palest. Down: work on the size of the drop so the
  // biggest drop is darkest.
  const upSizes = values.filter((v) => v > 0);
  const downSizes = values.filter((v) => v < 0).map((v) => -v);
  const upExtreme = extremeOf(upSizes);
  const downExtreme = extremeOf(downSizes);
  const up = arm(upSizes.filter((v) => v !== upExtreme), UP_PALETTE);
  const down = arm(downSizes.filter((v) => v !== downExtreme), DOWN_PALETTE);
  const label = (min, max) => (min === max ? signedAmount(min) : `${signedAmount(min)} to ${signedAmount(max)}`);
  const legend = [
    ...(downExtreme !== null ? [{ color: EXTREME_DOWN_COLOR, label: `${signedAmount(-downExtreme)} (extreme)` }] : []),
    ...[...down.ranges.keys()].sort((x, y) => y - x).map((b) => {
      const r = down.ranges.get(b);
      return { color: r.color, label: label(-r.max, -r.min) };
    }),
    ...(values.some((v) => v === 0) ? [{ color: NO_CHANGE_COLOR, label: '0' }] : []),
    ...[...up.ranges.keys()].sort((x, y) => x - y).map((b) => {
      const r = up.ranges.get(b);
      return { color: r.color, label: label(r.min, r.max) };
    }),
    ...(upExtreme !== null ? [{ color: EXTREME_UP_COLOR, label: `${signedAmount(upExtreme)} (extreme)` }] : []),
  ];
  return {
    legend,
    colorFor: (v) => {
      if (downExtreme !== null && v === -downExtreme) return EXTREME_DOWN_COLOR;
      if (upExtreme !== null && v === upExtreme) return EXTREME_UP_COLOR;
      if (v > 0 && up.band.has(v)) return up.colorOf(up.band.get(v));
      if (v < 0 && down.band.has(-v)) return down.colorOf(down.band.get(-v));
      return NO_CHANGE_COLOR;
    },
  };
}

// The county shading for one report mode, in the shape the map's
// renderChoropleth takes: values keyed by normalized county, colorFor(value),
// a legend, and tooltip(name, entry) for every county, listed or not.
export function reportHeat(report, mode) {
  const values = new Map();
  report.counties.forEach((c) => {
    const value = mode === 'rep-prev' ? c.prev : mode === 'rep-chg' ? c.cur - c.prev : c.cur;
    values.set(c.key, { ...c, value });
  });
  const list = [...values.values()].map((v) => v.value);
  let colorFor;
  let legend;
  if (mode === 'rep-chg') {
    ({ colorFor, legend } = changeBands(list));
  } else {
    const bands = heatBands(list);
    colorFor = bands.colorFor;
    legend = bands.legend.map((l) => ({ color: l.color, label: l.min === l.max ? formatAmount(l.min) : `${formatAmount(l.min)} to ${formatAmount(l.max)}` }));
  }
  const tooltip = (name, entry) => {
    const title = `<strong>${escapeHtml(name)} County</strong>`;
    if (!entry) return `${title}<br>no sales in this report`;
    const cases = (n) => `${formatAmount(n)} ${n === 1 ? 'case' : 'cases'}`;
    return `${title}<br>${escapeHtml(report.prevYear)}: ${cases(entry.prev)}`
      + `<br>${escapeHtml(report.curYear)}: ${cases(entry.cur)}`
      + `<br>Change: ${signedAmount(entry.cur - entry.prev)} (${pctText(entry.prev, entry.cur)})`;
  };
  return {
    values,
    colorFor,
    legend,
    tooltip,
    missingColor: HEAT_ZERO_COLOR,
    legendTitle: mode === 'rep-chg'
      ? 'Hot colors are down, cool greens are up, darker means a bigger change. Each side is split into up to 3 bands holding about the same number of counties. A county more than twice the next biggest change on its side gets its own extreme band.'
      : 'Darker means more cases. Counties are sorted into up to 7 bands holding about the same number of counties each.',
  };
}

// One line for the Shade bar: who, when, and the statewide totals.
export function reportSummary(report) {
  const { prev, cur } = report.totals;
  const parts = [];
  if (report.supplier) parts.push(report.supplier);
  if (report.period) parts.push(report.period);
  parts.push(`statewide ${formatAmount(prev)} to ${formatAmount(cur)} cases (${pctText(prev, cur)})`);
  return parts.join(' · ');
}
