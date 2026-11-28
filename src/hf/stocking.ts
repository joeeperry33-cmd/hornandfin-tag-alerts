import type { Env, Subscriber } from '../types';
import { layout, listHeaders, manageUrl, sendEmails, sendSms, unsubscribeUrl, type EmailMessage } from '../notify';
import { robotsAllows } from '../robots';
import { extractTables, parseCsv, type Table } from '../parsers/table';
import { escapeHtml, nowIso, STATES, textsEnabled } from '../util';
import { findOutfitters, waterKey } from './tools';

/** Free trout stocking alerts: read each state's stocking report, alert anglers who follow that water or county. */

export interface StockingSource {
  id: string;
  state: string;
  name: string;
  url: string;
  link_url: string;
  format: 'html' | 'csv' | 'json';
  config: string;
  check_minutes: number;
  active: number;
  last_checked: string | null;
  fail_count: number;
}

export interface StockingConfig {
  /** html/csv: pick the table whose header contains this text, or by index. */
  headerMatch?: string;
  tableIndex?: number;
  /** json: dotted path to the array of rows. */
  items?: string;
  /** Column header (substring, case-insensitive) or json field for each value. */
  water: string;
  county?: string;
  species?: string;
  date?: string;
  quantity?: string;
  /** Fixed species when the report doesn't say. */
  fixedSpecies?: string;
  /** Keep only stockings from the last N days (for year-to-date reports with thousands of rows). */
  sinceDays?: number;
  /** Regex removed from the water name, e.g. "View Water.*$" for a link label inside the cell. */
  waterStrip?: string;
  /** Regex with named groups (water, county) applied to the water cell, for reports that pack both into one cell. */
  waterRegex?: string;
  /** County codes used inside the water cell, e.g. {"CLAR":"Clark"}. */
  countyCodes?: Record<string, string>;
}

/** Split a packed water cell like "BATTLE GROUND LK (CLAR) Clark Region 5" into water and county. */
export function splitWater(cell: string, cfg: StockingConfig): { water: string; county: string | null } {
  if (!cfg.waterRegex) return { water: cell, county: null };
  const m = cell.match(new RegExp(cfg.waterRegex));
  if (!m?.groups) return { water: cell, county: null };
  const water = (m.groups.water ?? cell).replace(/\s+/g, ' ').trim();
  let county = m.groups.county?.trim() || null;
  if (county && cfg.countyCodes?.[county.toUpperCase()]) county = cfg.countyCodes[county.toUpperCase()];
  return { water, county };
}

export interface Stocking {
  water: string;
  county: string | null;
  species: string | null;
  quantity: number | null;
  stocked_on: string | null;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Turn the date formats state reports use into YYYY-MM-DD. */
export function parseStockDate(raw: string | number | null | undefined, now = new Date()): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' || /^\d{11,13}$/.test(String(raw).trim())) {
    const d = new Date(Number(raw));
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2}\b)/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  m = s.match(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/); // "Friday 11/13" (no year)
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) {
    const mon = Number(m[1]);
    let y = now.getUTCFullYear();
    if (mon > now.getUTCMonth() + 2) y--;
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  m = s.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s*(\d{4})?/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    const mon = MONTHS[m[1].toLowerCase()];
    let y = m[3] ? Number(m[3]) : now.getUTCFullYear();
    if (!m[3] && mon > now.getUTCMonth() + 2) y--; // "Dec 3" read in January is last year
    return `${y}-${String(mon).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return null;
}

/** Remove a column name repeated at the start or end of a cell (any case), as responsive tables do for phones. */
function stripLabel(cell: string, label?: string): string {
  if (!label || label.trim().length < 3) return cell;
  const l = label.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return cell.replace(new RegExp(`^${l}\\s*:?\\s*|\\s*${l}\\s*:?$`, 'i'), '').trim();
}

function col(header: string[], name?: string): number {
  if (!name) return -1;
  const n = name.toLowerCase();
  return header.findIndex((h) => h.toLowerCase().includes(n));
}

export function stockingsFromTable(table: Table, cfg: StockingConfig): Stocking[] {
  if (!table.length) return [];
  const [header, ...rows] = table;
  const w = col(header, cfg.water);
  if (w < 0) throw new Error(`no "${cfg.water}" column in ${header.join(' | ').slice(0, 200)}`);
  const c = col(header, cfg.county);
  const sp = col(header, cfg.species);
  const d = col(header, cfg.date);
  const q = col(header, cfg.quantity);
  const out: Stocking[] = [];
  const strip = cfg.waterStrip ? new RegExp(cfg.waterStrip, 'i') : null;
  for (const raw of rows) {
    // Some responsive tables repeat the column name inside each cell ("Carter Reservoir BODY OF WATER").
    const r = raw.map((v, i) => stripLabel((v ?? '').replace(/\s+/g, ' ').trim(), header[i]));
    let cell = r[w] ?? '';
    if (strip) cell = cell.replace(strip, '').trim();
    if (!cell) continue;
    const packed = splitWater(cell, cfg);
    const qty = q >= 0 ? parseInt((r[q] ?? '').replace(/[^0-9]/g, ''), 10) : NaN;
    out.push({
      water: packed.water.slice(0, 140),
      county: c >= 0 ? (r[c] ?? '').trim().replace(/ county$/i, '') || null : packed.county,
      species: sp >= 0 ? (r[sp] ?? '').trim() || null : cfg.fixedSpecies ?? null,
      quantity: Number.isFinite(qty) ? qty : null,
      stocked_on: d >= 0 ? parseStockDate(r[d]) : null,
    });
  }
  return out;
}

function at(obj: unknown, path?: string): unknown {
  if (!path) return obj;
  return path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

export function stockingsFromJson(data: unknown, cfg: StockingConfig): Stocking[] {
  const list = at(data, cfg.items);
  if (!Array.isArray(list)) throw new Error(`no array at ${cfg.items ?? '(root)'}`);
  return list
    .map((row) => {
      const v = (k?: string) => (k ? at(row, k) : undefined);
      let water = String(v(cfg.water) ?? '').trim();
      if (cfg.waterStrip) water = water.replace(new RegExp(cfg.waterStrip, 'i'), '').trim();
      const qty = parseInt(String(v(cfg.quantity) ?? '').replace(/[^0-9]/g, ''), 10);
      return {
        water: water.slice(0, 140),
        county: cfg.county ? String(v(cfg.county) ?? '').replace(/ county$/i, '').trim() || null : null,
        species: cfg.species ? String(v(cfg.species) ?? '').trim() || null : cfg.fixedSpecies ?? null,
        quantity: Number.isFinite(qty) ? qty : null,
        stocked_on: parseStockDate(v(cfg.date) as string | number | undefined),
      };
    })
    .filter((s) => s.water);
}

export function recentOnly(rows: Stocking[], cfg: StockingConfig, now = Date.now()): Stocking[] {
  if (!cfg.sinceDays) return rows;
  const since = new Date(now - cfg.sinceDays * 86_400_000).toISOString().slice(0, 10);
  return rows.filter((r) => r.stocked_on && r.stocked_on >= since);
}

export async function readStockingSource(env: Env, src: StockingSource): Promise<Stocking[]> {
  if (!(await robotsAllows(src.url, env.USER_AGENT))) throw new Error('disallowed by robots.txt');
  const res = await fetch(src.url, {
    headers: { 'user-agent': env.USER_AGENT, accept: 'text/html,text/csv,application/json,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const cfg = JSON.parse(src.config) as StockingConfig;
  if (src.format === 'json') return recentOnly(stockingsFromJson(await res.json(), cfg), cfg);
  const text = await res.text();
  const tables = src.format === 'csv' ? [parseCsv(text)] : extractTables(text);
  const table =
    cfg.tableIndex !== undefined
      ? tables[cfg.tableIndex]
      : tables.find((t) => t[0]?.join(' ').toLowerCase().includes((cfg.headerMatch ?? cfg.water).toLowerCase()));
  if (!table) throw new Error(`no matching table among ${tables.length}`);
  return recentOnly(stockingsFromTable(table, cfg), cfg);
}


/** State stocking reports we read. New entries are added to stocking_sources on the next run (existing rows,
 *  including ones turned off by hand, are left alone). Only official state agency reports. */
export const STOCKING_SEED: Omit<StockingSource, 'last_checked' | 'fail_count'>[] = [
  {
    id: 'id-fish-stocking', state: 'ID', name: 'Idaho Fish and Game fish stocking records',
    url: 'https://idfg.idaho.gov/ifwis/fishingplanner/api/2.0/stocking/?limit=250&offset=0&sort=stocked&order=desc',
    link_url: 'https://idfg.idaho.gov/ifwis/fishingplanner/stocking/', format: 'json',
    config: JSON.stringify({ items: 'rows', water: 'name', county: 'loc', species: 'spp', date: 'stocked', quantity: 'n' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'or-trout-schedule', state: 'OR', name: 'ODFW trout stocking schedule',
    url: 'https://myodfw.com/fishing/species/trout/stocking-schedule',
    link_url: 'https://myodfw.com/fishing/species/trout/stocking-schedule', format: 'html',
    config: JSON.stringify({ headerMatch: 'Waterbody', water: 'Waterbody', date: 'Week of', quantity: 'Total', fixedSpecies: 'Rainbow trout' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'ut-fish-stocking', state: 'UT', name: 'Utah DWR fish stocking report',
    url: 'https://dwrapps.utah.gov/fishstocking/Fish',
    link_url: 'https://dwrapps.utah.gov/fishstocking/Fish', format: 'html',
    config: JSON.stringify({ headerMatch: 'Water name', water: 'Water name', county: 'County', species: 'Species', quantity: 'Quantity', date: 'Date stocked', sinceDays: 45 }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'mt-fish-stocking', state: 'MT', name: 'Montana FWP fish stocking records',
    url: 'https://fwp-gis.mt.gov/arcgis/rest/services/fish/fishViewer/MapServer/38/query?where=1%3D1&outFields=WATERBODY,SPECIES,NUMFISH,PLANTDATE&orderByFields=PLANTDATE+DESC&resultRecordCount=300&returnGeometry=false&f=json',
    link_url: 'https://myfwp.mt.gov/fishMT/plants/plantsearchgrid', format: 'json',
    config: JSON.stringify({ items: 'features', water: 'attributes.WATERBODY', species: 'attributes.SPECIES', quantity: 'attributes.NUMFISH', date: 'attributes.PLANTDATE', sinceDays: 400 }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'co-stocking-report', state: 'CO', name: 'Colorado Parks and Wildlife fish stocking report',
    url: 'https://cpw.state.co.us/activities/fishing/fishing-awards-and-records/fish-stocking-report',
    link_url: 'https://cpw.state.co.us/activities/fishing/fishing-awards-and-records/fish-stocking-report', format: 'html',
    config: JSON.stringify({ headerMatch: 'Body of Water', water: 'Body of Water', date: 'Report Date', fixedSpecies: 'Catchable trout' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'va-trout-stocking', state: 'VA', name: 'Virginia DWR daily trout stocking schedule',
    url: 'https://dwr.virginia.gov/fishing/trout-stocking-schedule/',
    link_url: 'https://dwr.virginia.gov/fishing/trout-stocking-schedule/', format: 'html',
    config: JSON.stringify({ headerMatch: 'Waterbody', water: 'Waterbody', county: 'County', species: 'Species', date: 'Date', waterStrip: '\\s*\\[.*$' }),
    check_minutes: 720, active: 1,
  },
  {
    // NM only posts PDFs: JP uploads each weekly report, scripts/stocking/nm_pdf.py in the draw-odds repo turns it into JSON.
    id: 'nm-stocking-report', state: 'NM', name: 'New Mexico Department of Wildlife stocking report',
    url: 'https://cdn.jsdelivr.net/gh/joeeperry33-cmd/hornandfin-draw-odds@main/data/stocking/nm.json',
    link_url: 'https://wildlife.dgf.nm.gov/fishing/weekly-report/', format: 'json',
    config: JSON.stringify({ items: 'rows', water: 'water', species: 'species', quantity: 'quantity', date: 'stocked_on' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'tn-trout-stocking', state: 'TN', name: 'TWRA trout stocking locations report',
    url: 'https://www.tn.gov/twra/fishing/trout-information-stockings/_jcr_content/contentFullWidth/tn_complex_datatable.exceldriven.json',
    link_url: 'https://www.tn.gov/twra/fishing/trout-information-stockings.html', format: 'json',
    config: JSON.stringify({ items: 'data', water: 'Destination', county: 'County', species: 'Species', date: 'Stocking Date' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'ca-fish-plants', state: 'CA', name: 'CDFW fish planting schedule',
    url: 'https://nrm.dfg.ca.gov/FishPlants/',
    link_url: 'https://nrm.dfg.ca.gov/FishPlants/', format: 'html',
    config: JSON.stringify({ headerMatch: 'Water Name', water: 'Water Name', county: 'Counties', species: 'Species', date: 'Week of Plant', waterStrip: '\\s*View Water.*$' }),
    check_minutes: 720, active: 1,
  },
  {
    id: 'sc-trout-stocking', state: 'SC', name: 'SCDNR weekly trout stocking summary',
    url: 'https://www.dnr.sc.gov/fish/stocking/results.html',
    link_url: 'https://www.dnr.sc.gov/fish/stocking/results.html', format: 'html',
    config: JSON.stringify({ headerMatch: 'River / Lake', water: 'River', date: 'Day', fixedSpecies: 'Trout' }),
    check_minutes: 720, active: 1,
  },
];

export async function seedStockingSources(env: Env): Promise<void> {
  await env.DB.batch(
    STOCKING_SEED.map((s) =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO stocking_sources (id, state, name, url, link_url, format, config, check_minutes, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(s.id, s.state, s.name, s.url, s.link_url, s.format, s.config, s.check_minutes, s.active),
    ),
  );
}

/** Recent stockings in a state for the public state pages (newest first). */
export async function recentStockings(env: Env, state: string, days = 60, limit = 40): Promise<{ state: string; stockings: unknown[]; sources: { name: string; url: string }[]; older?: boolean }> {
  const out = await recentWithin(env, state, days, limit);
  if (out.stockings.length || days >= 400) return out;
  // Off season: show the latest stockings from the past year instead of nothing.
  const older = await recentWithin(env, state, 400, 15);
  return { ...older, older: older.stockings.length > 0 };
}

async function recentWithin(env: Env, state: string, days: number, limit: number) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT r.water, r.county, r.species, r.quantity, r.stocked_on, s.name AS source, s.link_url
       FROM stocking_reports r JOIN stocking_sources s ON s.id = r.source_id
      WHERE r.state = ? AND s.active = 1 AND r.stocked_on IS NOT NULL AND r.stocked_on >= ? AND r.stocked_on <= ?
      ORDER BY r.stocked_on DESC, r.water LIMIT ?`,
  )
    .bind(state, since, new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10), limit)
    .all<{ water: string; county: string | null; species: string | null; quantity: number | null; stocked_on: string; source: string; link_url: string }>();
  const sources = [...new Map(results.map((r) => [r.link_url, { name: r.source, url: r.link_url }])).values()];
  return { state, stockings: results.map(({ source, link_url, ...r }) => r), sources };
}

/** Read every due source and store new stockings. The first read of a source is the baseline: no alerts for it. */
export async function checkStocking(env: Env, onlyId?: string): Promise<{ checked: number; added: number; errors: string[] }> {
  await seedStockingSources(env).catch((e) => console.log('stocking seed failed', String(e)));
  const { results: sources } = await env.DB.prepare(onlyId ? 'SELECT * FROM stocking_sources WHERE id = ?' : 'SELECT * FROM stocking_sources WHERE active = 1')
    .bind(...(onlyId ? [onlyId] : []))
    .all<StockingSource>();
  let checked = 0;
  let added = 0;
  const errors: string[] = [];
  for (const src of sources) {
    const due = !src.last_checked || Date.now() - Date.parse(src.last_checked) >= src.check_minutes * 60_000;
    if (!onlyId && !due) continue;
    checked++;
    try {
      const rows = await readStockingSource(env, src);
      const prior = await env.DB.prepare('SELECT COUNT(*) AS n FROM stocking_reports WHERE source_id = ?').bind(src.id).first<{ n: number }>();
      const baseline = (prior?.n ?? 0) === 0 ? 1 : 0;
      const ts = nowIso();
      const stmts = rows.map((r) =>
        env.DB.prepare(
          `INSERT OR IGNORE INTO stocking_reports (source_id, state, water, water_key, county, species, quantity, stocked_on, first_seen, baseline)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(src.id, src.state, r.water, waterKey(r.water), r.county, r.species, r.quantity, r.stocked_on, ts, baseline),
      );
      for (let i = 0; i < stmts.length; i += 50) {
        const res = await env.DB.batch(stmts.slice(i, i + 50));
        added += res.reduce((n, x) => n + (x.meta.changes ?? 0), 0);
      }
      // Once a source gives real dates, drop its older undated rows (left from before its dates parsed).
      if (rows.some((r) => r.stocked_on)) {
        await env.DB.prepare('DELETE FROM stocking_reports WHERE source_id = ? AND stocked_on IS NULL').bind(src.id).run();
      }
      await env.DB.prepare('UPDATE stocking_sources SET last_checked = ?, last_status = 200, last_error = NULL, fail_count = 0 WHERE id = ?').bind(ts, src.id).run();
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
      errors.push(`${src.id}: ${msg}`);
      await env.DB.prepare('UPDATE stocking_sources SET last_checked = ?, last_error = ?, fail_count = fail_count + 1 WHERE id = ?').bind(nowIso(), msg, src.id).run();
    }
  }
  return { checked, added, errors };
}

interface NewStocking {
  id: number;
  state: string;
  water: string;
  water_key: string;
  county: string | null;
  species: string | null;
  quantity: number | null;
  stocked_on: string | null;
  link_url: string;
}

interface Follow {
  subscriber_id: string;
  state: string;
  water_key: string;
  county: string;
}

export function followMatches(f: Follow, s: NewStocking): boolean {
  if (f.state !== s.state) return false;
  if (f.water_key === '*') return !!s.county && f.county.toLowerCase() === s.county.toLowerCase();
  return s.water_key === f.water_key || s.water_key.startsWith(`${f.water_key} `);
}

function line(s: NewStocking): string {
  const what = [s.quantity ? `${s.quantity.toLocaleString('en-US')}` : '', s.species ?? 'fish'].filter(Boolean).join(' ');
  const when = s.stocked_on ? ` on ${new Date(`${s.stocked_on}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}` : '';
  return `${s.water}${s.county ? ` (${s.county} County)` : ''}: ${what} stocked${when}`;
}

/** Email (and, with consent, text) anglers about new stockings on waters they follow. Dry run until STOCKING_LIVE is "true". */
export async function sendStockingAlerts(env: Env): Promise<{ emails: number; sms: number; dryRun: boolean }> {
  const live = env.STOCKING_LIVE === 'true';
  const since = new Date(Date.now() - 48 * 3600_000).toISOString();
  const { results: fresh } = await env.DB.prepare(
    `SELECT r.id, r.state, r.water, r.water_key, r.county, r.species, r.quantity, r.stocked_on, s.link_url
     FROM stocking_reports r JOIN stocking_sources s ON s.id = r.source_id WHERE r.baseline = 0 AND r.first_seen >= ?`,
  )
    .bind(since)
    .all<NewStocking>();
  if (!fresh.length) return { emails: 0, sms: 0, dryRun: !live };
  const { results: follows } = await env.DB.prepare(
    `SELECT f.subscriber_id, f.state, f.water_key, f.county FROM stocking_follows f JOIN subscribers s ON s.id = f.subscriber_id
     WHERE f.confirm_token IS NULL AND s.verified_at IS NOT NULL AND s.unsubscribed_at IS NULL`,
  ).all<Follow>();
  const ids = fresh.map((s) => s.id);
  const { results: doneRows } = await env.DB.prepare(`SELECT report_id, subscriber_id, channel FROM stocking_deliveries WHERE report_id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all<{ report_id: number; subscriber_id: string; channel: string }>();
  const done = new Set(doneRows.map((r) => `${r.report_id}:${r.subscriber_id}:${r.channel}`));

  const bySub = new Map<string, NewStocking[]>();
  for (const f of follows) {
    for (const s of fresh) {
      if (!followMatches(f, s) || done.has(`${s.id}:${f.subscriber_id}:email`)) continue;
      const list = bySub.get(f.subscriber_id) ?? [];
      if (!list.some((x) => x.id === s.id)) list.push(s);
      bySub.set(f.subscriber_id, list);
    }
  }
  if (!bySub.size) return { emails: 0, sms: 0, dryRun: !live };
  const subIds = [...bySub.keys()];
  const { results: subs } = await env.DB.prepare(`SELECT * FROM subscribers WHERE id IN (${subIds.map(() => '?').join(',')})`).bind(...subIds).all<Subscriber>();

  const emails: { msg: EmailMessage; sub: Subscriber; list: NewStocking[] }[] = [];
  for (const sub of subs) {
    const list = bySub.get(sub.id)!;
    const first = list[0];
    const nearby = first.county ? (await findOutfitters(env, { state: first.state, county: first.county, directory: 'Fish', limit: 3 })).listings : [];
    const nearbyHtml = nearby.length
      ? `<div style="margin-top:18px;font-size:14px"><strong>Nearby on Horn & Fin</strong><br>${nearby
          .map((l) => `<a href="${escapeHtml(l.url)}" style="color:#1f3d35">${escapeHtml(l.title)}</a>${l.featured ? ' <span style="color:#5b6b5e">(Featured)</span>' : ''}`)
          .join('<br>')}</div>`
      : '';
    const inner = `<div style="font-size:14px;color:#5b6b5e;margin-bottom:14px">Stocking alerts for the waters you follow.</div>
${list.map((s) => `<div style="border-left:4px solid #2f7d5b;padding:8px 12px;margin:0 0 12px;font-size:16px">${escapeHtml(line(s))}<br><a href="${escapeHtml(s.link_url)}" style="font-size:14px;color:#1f3d35">State stocking report</a></div>`).join('')}
${nearbyHtml}
<div style="font-size:12px;color:#5b6b5e;margin-top:14px">From the ${escapeHtml(STATES[first.state] ?? first.state)} stocking report. Check current fishing rules before you go.</div>`;
    emails.push({
      sub,
      list,
      msg: {
        to: sub.email,
        subject: list.length === 1 ? `Just stocked: ${list[0].water}` : `${list.length} of your waters were just stocked`,
        html: layout(env, sub, inner),
        text: `${list.map(line).join('\n')}\n${first.link_url}\nManage alerts: ${manageUrl(env, sub)}\nUnsubscribe: ${unsubscribeUrl(env, sub)}`,
        headers: listHeaders(env, sub),
      },
    });
  }
  const texts = textsEnabled(env)
    ? emails.filter((e) => e.sub.phone && e.sub.sms_consent_at && !e.sub.sms_stopped && !done.has(`${e.list[0].id}:${e.sub.id}:sms`)).slice(0, 60)
    : [];
  if (!live) {
    console.log(`[stocking dry-run] ${fresh.length} new stockings; would email ${emails.length} and text ${texts.length}`);
    return { emails: emails.length, sms: texts.length, dryRun: true };
  }
  const sent = await sendEmails(env, emails.map((e) => e.msg));
  const ts = nowIso();
  const rows: [number, string, string][] = [];
  emails.forEach((e, i) => sent[i] && e.list.forEach((s) => rows.push([s.id, e.sub.id, 'email'])));
  let sms = 0;
  for (const t of texts) {
    const body = `Horn & Fin: just stocked, ${line(t.list[0])}${t.list.length > 1 ? ` +${t.list.length - 1} more` : ''}. Reply STOP to end texts.`;
    if (await sendSms(env, t.sub.phone!, body)) {
      sms++;
      rows.push([t.list[0].id, t.sub.id, 'sms']);
    }
  }
  const stmts = rows.map(([r, s, c]) => env.DB.prepare('INSERT OR IGNORE INTO stocking_deliveries (report_id, subscriber_id, channel, sent_at) VALUES (?, ?, ?, ?)').bind(r, s, c, ts));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return { emails: sent.filter(Boolean).length, sms, dryRun: false };
}

/** Waters on file for a state, for the follow box's type-ahead. */
export async function stockedWaters(env: Env, state: string, q: string): Promise<{ water: string; county: string | null }[]> {
  const { results } = await env.DB.prepare(
    'SELECT water, county FROM stocking_reports WHERE state = ? AND water_key LIKE ? GROUP BY water_key ORDER BY MAX(first_seen) DESC LIMIT 15',
  )
    .bind(state, `%${waterKey(q)}%`)
    .all<{ water: string; county: string | null }>();
  return results;
}
