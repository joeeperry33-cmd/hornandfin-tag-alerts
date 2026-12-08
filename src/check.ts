import { parseChange, type ChangeConfig } from './parsers/change';
import { parseLinks, type LinksConfig } from './parsers/links';
import { fetchFormReports, type FormConfig } from './parsers/form';
import { fetchJsonFeed, type JsonConfig } from './parsers/json';
import { checkApifyPdfs, checkBrightDataPdfs, type ApifyPdfConfig, type BrightDataConfig } from './parsers/brightdata';
import { checkApifyTask, type ApifyConfig } from './parsers/apify';
import { noteEmptyList, noteFailure, noteSuccess } from './health';
import { coloradoRunDate, parseColorado } from './parsers/colorado';
import { readPdfViewerText } from './browser';
import { parseTable, type TableConfig } from './parsers/table';
import { robotsAllows } from './robots';
import { mergeFacets, type Opening, type TagFacets } from './tagtype';
import type { Env, ParsedListing, ParseResult, Source } from './types';
import { inSeason, nowIso, STATES } from './util';

const MAX_SOURCES_PER_RUN = 25;
const MAX_LISTINGS_PER_EVENT = 15;
const OFF_SEASON_MINUTES = 24 * 60;

/** Check more often during a state's busy first-come weeks (e.g. Wyoming's mid-July sale). */
export function rushMinutes(src: Source, now = new Date()): number | null {
  if (!src.rush) return null;
  try {
    const windows = JSON.parse(src.rush) as { start: string; end: string; minutes: number }[];
    const hits = windows.filter((w) => inSeason(w.start, w.end, now)).map((w) => w.minutes);
    return hits.length ? Math.min(...hits) : null;
  } catch {
    return null;
  }
}

function offSeasonSetting(src: Source): unknown {
  try {
    return JSON.parse(src.parser_config ?? '{}').offSeason;
  } catch {
    return undefined;
  }
}

/** Sources set to {"offSeason":"pause"} aren't checked at all outside their season (paid scrapers). */
export function pausedNow(src: Source, now = new Date()): boolean {
  if (inSeason(src.season_start, src.season_end, now) || rushMinutes(src, now)) return false;
  return offSeasonSetting(src) === 'pause';
}

/**
 * Minutes between checks right now. Outside its season a source is checked daily, or as its
 * {"offSeason": minutes} setting says (e.g. 10080 = weekly, to confirm a paid scraper still works),
 * or not at all with {"offSeason": "pause"}.
 */
export function checkInterval(src: Source, now = new Date()): number {
  const rush = rushMinutes(src, now);
  if (rush) return Math.min(rush, src.check_minutes);
  if (inSeason(src.season_start, src.season_end, now)) return src.check_minutes;
  const off = offSeasonSetting(src);
  if (off === 'pause') return Infinity;
  return typeof off === 'number' && off > 0 ? off : OFF_SEASON_MINUTES;
}

export function isDue(src: Source, now = new Date()): boolean {
  const interval = checkInterval(src, now);
  if (!Number.isFinite(interval)) return false;
  if (!src.last_checked) return true;
  // Back off failing sources: double the interval per failure, up to a day.
  const backoff = Math.min(interval * 2 ** Math.min(src.fail_count, 5), Math.max(interval, OFF_SEASON_MINUTES));
  const elapsed = (now.getTime() - new Date(src.last_checked).getTime()) / 60000;
  return elapsed >= backoff - 1;
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function fetchSource(env: Env, src: Source): Promise<{ status: number; body: ArrayBuffer | null }> {
  if (!(await robotsAllows(src.url, env.USER_AGENT))) throw new Error('disallowed by robots.txt');
  let res: Response;
  try {
    res = await fetch(src.url, {
      headers: {
        'user-agent': env.USER_AGENT,
        accept: src.format === 'pdf' ? 'application/pdf,*/*' : 'text/html,application/xhtml+xml,text/csv,application/json,*/*',
        'accept-language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
      cf: { cacheTtl: 0 },
    } as RequestInit);
  } catch (err) {
    throw new Error(`fetch failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  }
  if (!res.ok) {
    // Keep a snippet of the error page: it shows which firewall (Akamai, Cloudflare, Imperva...) refused us.
    const server = res.headers.get('server') ?? '';
    const snippet = (await res.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new HttpError(res.status, `HTTP ${res.status}${server ? ` from ${server}` : ''}: ${snippet}`);
  }
  try {
    return { status: res.status, body: await res.arrayBuffer() };
  } catch (err) {
    throw new Error(`reading body failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  }
}

export async function parseSource(src: Source, body: ArrayBuffer): Promise<ParseResult> {
  const cfg = src.parser_config ? JSON.parse(src.parser_config) : {};
  if (src.parser === 'table') {
    try {
      return await parseTable(body, src.format, cfg as TableConfig);
    } catch (err) {
      // Table missing or laid out differently (often a brief outage page). Record the error and
      // keep the last good snapshot instead of alerting on unrelated page text.
      throw new Error(`Hunt table not readable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (src.parser === 'links') return parseLinks(body, src.url, cfg as LinksConfig);
  return parseChange(body, src.format, cfg as ChangeConfig);
}

interface ListingRow {
  id: string;
  hunt_key: string;
  quantity: number | null;
  gone_at: string | null;
}

export interface ListingDiff {
  added: ParsedListing[];
  increased: { listing: ParsedListing; from: number | null }[];
  goneKeys: string[];
}

export function diffListings(previous: ListingRow[], current: ParsedListing[]): ListingDiff {
  const prev = new Map(previous.map((r) => [r.hunt_key, r]));
  const added: ParsedListing[] = [];
  const increased: { listing: ParsedListing; from: number | null }[] = [];
  for (const l of current) {
    const p = prev.get(l.key);
    if (!p || p.gone_at) added.push(l);
    else if (l.quantity !== null && p.quantity !== null && l.quantity > p.quantity) increased.push({ listing: l, from: p.quantity });
  }
  const now = new Set(current.map((l) => l.key));
  const goneKeys = previous.filter((r) => !r.gone_at && !now.has(r.hunt_key)).map((r) => r.hunt_key);
  return { added, increased, goneKeys };
}

function describe(l: ParsedListing): string {
  return l.quantity !== null ? `${l.label} (${l.quantity} available)` : l.label;
}

function sourceDefaults(src: Source): TagFacets {
  try {
    const cfg = src.parser_config ? JSON.parse(src.parser_config) : {};
    return mergeFacets({}, cfg.defaults);
  } catch {
    return {};
  }
}

function sourceOpening(src: Source): Opening {
  return src.opening === 'returned' || src.opening === 'reissue' ? src.opening : 'leftover';
}

async function insertEvent(
  env: Env,
  src: Source,
  kind: 'new_listing' | 'quantity_up' | 'page_changed',
  title: string,
  detail: string | null,
  species: string | null,
  opening: Opening,
  facets: TagFacets,
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO events (source_id, kind, state, species, title, detail, link_url, created_at, opening, weapon, sex, residency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(src.id, kind, src.state, species, title, detail, src.link_url || src.url, nowIso(), opening, facets.weapon ?? null, facets.sex ?? null, facets.residency ?? null)
    .first<{ id: number }>();
  return row!.id;
}

async function insertItems(env: Env, eventId: number, items: { listing: ParsedListing; from: number | null }[]): Promise<void> {
  const stmts = items.map(({ listing: l, from }) =>
    env.DB.prepare(
      'INSERT INTO event_items (event_id, label, species, quantity, prev_quantity, weapon, sex, residency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(eventId, l.label, normalizeSpecies(l.species), l.quantity, from, l.weapon ?? null, l.sex ?? null, l.residency ?? null),
  );
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
}

async function applyListings(env: Env, src: Source, current: ParsedListing[], baseline: boolean): Promise<number> {
  const { results } = await env.DB.prepare(
    'SELECT id, hunt_key, quantity, gone_at FROM listings WHERE source_id = ?',
  )
    .bind(src.id)
    .all<ListingRow>();
  const diff = diffListings(results, current);
  const ts = nowIso();
  const stmts: D1PreparedStatement[] = [];
  for (const l of current) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO listings (id, source_id, hunt_key, label, species, quantity, first_seen, last_seen, gone_at, weapon, sex, residency)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, species = excluded.species,
           quantity = excluded.quantity, last_seen = excluded.last_seen, gone_at = NULL,
           weapon = excluded.weapon, sex = excluded.sex, residency = excluded.residency`,
      ).bind(`${src.id}:${l.key}`, src.id, l.key, l.label, l.species ?? null, l.quantity, ts, ts, l.weapon ?? null, l.sex ?? null, l.residency ?? null),
    );
  }
  for (const key of diff.goneKeys) {
    stmts.push(env.DB.prepare('UPDATE listings SET gone_at = ? WHERE id = ?').bind(ts, `${src.id}:${key}`));
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  // First time this source yields rows (new source, or table parsing just started working):
  // record them quietly instead of announcing every existing hunt as "new".
  // News-style sources are often empty for months; their first post after the baseline is the alert.
  if (baseline || (results.length === 0 && src.parser !== 'links')) return 0;

  const stateName = STATES[src.state] ?? src.state;
  const opening = sourceOpening(src);
  const defaults = sourceDefaults(src);
  let events = 0;
  // One alert per change. Each hunt is stored as an item with its own species and tag type, and
  // every subscriber's email lists only the hunts that match their settings.
  if (diff.added.length) {
    // News-style sources (a new release or list link) read as an announcement, not a hunt.
    const title =
      src.parser === 'links'
        ? diff.added.length === 1
          ? `${stateName}: ${diff.added[0].label}`
          : `${stateName}: ${diff.added.length} new leftover-tag posts on the ${src.name}`
        : diff.added.length === 1
          ? `${stateName}: ${describe(diff.added[0])} just opened up`
          : `${stateName}: ${diff.added.length} hunts just opened up on the ${src.name}`;
    const shown = diff.added.slice(0, MAX_LISTINGS_PER_EVENT).map(describe);
    const more = diff.added.length - shown.length;
    const id = await insertEvent(env, src, 'new_listing', title, shown.join('\n') + (more > 0 ? `\n…and ${more} more` : ''), speciesOf(diff.added, src), opening, defaults);
    await insertItems(env, id, diff.added.map((listing) => ({ listing, from: null })));
    events++;
  }
  if (diff.increased.length) {
    const title =
      diff.increased.length === 1
        ? `${stateName}: more tags returned for ${diff.increased[0].listing.label}`
        : `${stateName}: tags returned in ${diff.increased.length} hunts on the ${src.name}`;
    const lines = diff.increased.slice(0, MAX_LISTINGS_PER_EVENT).map(({ listing, from }) => `${listing.label}: ${from ?? 0} → ${listing.quantity}`);
    // A count going back up on a leftover list means hunters returned tags.
    const id = await insertEvent(env, src, 'quantity_up', title, lines.join('\n'), speciesOf(diff.increased.map((d) => d.listing), src), 'returned', defaults);
    await insertItems(env, id, diff.increased);
    events++;
  }
  return events;
}

function speciesOf(listings: ParsedListing[], src: Source): string | null {
  const set = new Set(listings.map((l) => normalizeSpecies(l.species)).filter(Boolean) as string[]);
  return set.size ? [...set].join(',') : src.species;
}

const KNOWN_SPECIES: Record<string, string> = {
  elk: 'elk', deer: 'deer', 'mule deer': 'deer', whitetail: 'deer', 'white-tailed deer': 'deer',
  pronghorn: 'pronghorn', antelope: 'pronghorn', moose: 'moose', 'bighorn sheep': 'sheep', sheep: 'sheep',
  'mountain goat': 'goat', goat: 'goat', bear: 'bear', 'black bear': 'bear', turkey: 'turkey',
  javelina: 'javelina', peccary: 'javelina',
};

/** Map a page's species text ("Mule Deer", "Antelope") onto our species keys. */
export function normalizeSpecies(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.toLowerCase().trim();
  if (KNOWN_SPECIES[s]) return KNOWN_SPECIES[s];
  for (const [k, v] of Object.entries(KNOWN_SPECIES)) if (s.includes(k)) return v;
  return 'other';
}


/** Fetch and read one source without saving anything (used by checks and the owner preview). */
export async function readSource(env: Env, src: Source): Promise<{ status: number; parsed: ParseResult }> {
  let status = 0;
  let parsed: ParseResult;
  if (src.parser === 'snapshot') {
    // Text copied from the state's PDF viewer, either by Cloudflare's cloud browser (when the config
    // has "cloud") or by a browser on the owner's computer (see migrations/0013). Both save to snapshots,
    // so the computer job keeps working as a backup.
    const cfg = JSON.parse(src.parser_config ?? '{}') as { staleHours?: number; cloud?: { url: string; everyMinutes?: number } };
    let snap = await env.DB.prepare('SELECT body, captured_at FROM snapshots WHERE source_id = ?')
      .bind(src.id)
      .first<{ body: string; captured_at: string }>();
    const ageMinutes = () => (snap ? (Date.now() - new Date(snap.captured_at).getTime()) / 60_000 : Infinity);
    let cloudError = '';
    if (cfg.cloud?.url && ageMinutes() >= (cfg.cloud.everyMinutes ?? 55)) {
      try {
        const body = await readPdfViewerText(env, cfg.cloud.url);
        await parseColorado(body); // throws if the viewer text has no hunt codes
        const captured_at = nowIso();
        await env.DB.prepare(
          'INSERT INTO snapshots (source_id, body, captured_at) VALUES (?, ?, ?) ON CONFLICT(source_id) DO UPDATE SET body = excluded.body, captured_at = excluded.captured_at',
        )
          .bind(src.id, body, captured_at)
          .run();
        snap = { body, captured_at };
      } catch (err) {
        cloudError = `cloud browser failed: ${err instanceof Error ? err.message : String(err)}`;
        console.log(`${src.id}: ${cloudError}`);
      }
    }
    if (!snap) throw new Error(cloudError || 'No browser snapshot yet');
    if (ageMinutes() / 60 > (cfg.staleHours ?? 6)) {
      throw new Error(
        `Browser snapshot is ${Math.round(ageMinutes() / 60)} hours old (last list run ${coloradoRunDate(snap.body) ?? 'unknown'})` +
          (cloudError ? `; ${cloudError}` : '; is the computer on with the Claude app open?'),
      );
    }
    status = 200;
    parsed = await parseColorado(snap.body);
  } else if (src.parser === 'apify') {
    // State page blocks automated checks: run the owner's Apify task and read its rows.
    const report = await checkApifyTask(env, JSON.parse(src.parser_config ?? '{}') as ApifyConfig);
    console.log(`${src.id}: read via ${report.via}`);
    status = report.status;
    parsed = report.result;
  } else if (src.parser === 'brightdata_pdf') {
    // State page blocks automated checks: the owner's Bright Data scraper finds the PDFs, we read them.
    const report = await checkBrightDataPdfs(env, src.id, JSON.parse(src.parser_config ?? '{}') as BrightDataConfig);
    status = report.status;
    parsed = report.result;
  } else if (src.parser === 'apify_pdf') {
    // Same, but the owner's Apify task finds the PDFs.
    const report = await checkApifyPdfs(env, src.id, JSON.parse(src.parser_config ?? '{}') as ApifyPdfConfig);
    status = report.status;
    parsed = report.result;
  } else if (src.parser === 'form' || src.parser === 'json') {
    if (!(await robotsAllows(src.url, env.USER_AGENT))) throw new Error('disallowed by robots.txt');
    const headers = { 'user-agent': env.USER_AGENT, 'accept-language': 'en-US,en;q=0.9' };
    const report =
      src.parser === 'form'
        ? await fetchFormReports(src.url, JSON.parse(src.parser_config ?? '{}') as FormConfig, headers)
        : await fetchJsonFeed(src.url, JSON.parse(src.parser_config ?? '{}') as JsonConfig, headers);
    status = report.status;
    parsed = report.result;
  } else {
    const fetched = await fetchSource(env, src);
    status = fetched.status;
    if (!fetched.body) throw new Error(`HTTP ${fetched.status}`);
    parsed = await parseSource(src, fetched.body);
  }
  return { status, parsed };
}

/** Check one source; returns how many alert events it created. */
export async function checkSource(env: Env, src: Source): Promise<number> {
  const ts = nowIso();
  let status = 0;
  try {
    const read = await readSource(env, src);
    status = read.status;
    const parsed = read.parsed;
    const baseline = !src.last_hash;
    const changed = !baseline && parsed.hash !== src.last_hash;
    let events = 0;

    if (parsed.listings) {
      if (!baseline && changed && parsed.listings.length === 0) {
        const prev = await env.DB.prepare('SELECT COUNT(*) AS n FROM listings WHERE source_id = ? AND gone_at IS NULL').bind(src.id).first<{ n: number }>();
        await noteEmptyList(env, src, prev?.n ?? 0).catch((e) => console.error('health email failed', e));
      }
      if (baseline || changed) events = await applyListings(env, src, parsed.listings, baseline);
    } else if (changed) {
      const stateName = STATES[src.state] ?? src.state;
      await insertEvent(
          env,
          src,
          'page_changed',
          `${stateName}: the ${src.name} page changed`,
          `This list doesn't post hunt-by-hunt counts, so we can't tell you exactly what changed. Check the page to see if tags opened up.${src.notes ? `\n${src.notes}` : ''}`,
          src.species,
          sourceOpening(src),
          sourceDefaults(src),
        );
      events = 1;
    }

    await env.DB.prepare(
      `UPDATE sources SET last_hash = ?, last_checked = ?, last_status = ?, fail_count = 0, last_error = NULL,
         last_changed = CASE WHEN ? THEN ? ELSE last_changed END WHERE id = ?`,
    )
      .bind(parsed.hash, ts, status, changed ? 1 : 0, ts, src.id)
      .run();
    if (src.fail_count > 0) await noteSuccess(env, src).catch((e) => console.error('health email failed', e));
    return events;
  } catch (err) {
    if (err instanceof HttpError) status = err.status;
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error(`check ${src.id} failed:`, message);
    await env.DB.prepare('UPDATE sources SET last_checked = ?, last_status = ?, last_error = ?, fail_count = fail_count + 1 WHERE id = ?')
      .bind(ts, status, message, src.id)
      .run();
    await noteFailure(env, src, message, src.fail_count + 1).catch((e) => console.error('health email failed', e));
    return 0;
  }
}

export async function runChecks(env: Env, onlyId?: string): Promise<{ checked: number; events: number }> {
  const { results } = onlyId
    ? await env.DB.prepare('SELECT * FROM sources WHERE id = ?').bind(onlyId).all<Source>()
    : await env.DB.prepare('SELECT * FROM sources WHERE active = 1 ORDER BY last_checked IS NOT NULL, last_checked').all<Source>();
  const now = new Date();
  const due = onlyId ? results : results.filter((s) => isDue(s, now)).slice(0, MAX_SOURCES_PER_RUN);
  let events = 0;
  // Sequential on purpose: polite to agency servers and easy on subrequest limits.
  for (const src of due) events += await checkSource(env, src);
  return { checked: due.length, events };
}
