import type { Env } from '../types';
import { decodeEntities } from '../util';

/**
 * ScrapingDog as the first try for states that block automated checks, with the owner's Apify task
 * as the backup. ScrapingDog fetches the page through its proxies and we read it here the same way
 * the Apify task's page function does, so the result has the same shape as one Apify dataset item.
 *
 * Credits (Lite plan, 200,000 a month): plain 1, premium (residential) 10, JS rendering 5,
 * premium + JS 25.
 */
export interface ScrapingDogConfig {
  /** Page (or feed) to fetch. */
  url: string;
  /** How to read the page: one of the extractors below. */
  extract: 'ma_table' | 'me_notice' | 'nj_feed';
  /** Residential proxy (10 credits; default true, these states block datacenter addresses). */
  premium?: boolean;
  /** Render JavaScript (adds credits; only when the data isn't in the page's HTML). */
  dynamic?: boolean;
  /** With dynamic: milliseconds to wait after load. */
  wait?: number;
  /** Headers to send to the state site (turns on ScrapingDog's custom headers). */
  headers?: Record<string, string>;
}

export async function fetchViaScrapingDog(env: Env, cfg: ScrapingDogConfig): Promise<string> {
  if (!env.SCRAPINGDOG_API_KEY) throw new Error('SCRAPINGDOG_API_KEY is not set in Cloudflare');
  const q = new URLSearchParams({ api_key: env.SCRAPINGDOG_API_KEY, url: cfg.url });
  if (cfg.premium ?? true) q.set('premium', 'true');
  if (cfg.dynamic) {
    q.set('dynamic', 'true');
    if (cfg.wait) q.set('wait', String(cfg.wait));
  } else q.set('dynamic', 'false');
  if (cfg.headers) q.set('custom_headers', 'true');
  const res = await fetch(`https://api.scrapingdog.com/scrape?${q}`, {
    headers: cfg.headers ?? {},
    signal: AbortSignal.timeout(90_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`ScrapingDog: HTTP ${res.status} ${body.replace(/\s+/g, ' ').slice(0, 120)}`);
  return body;
}

const clean = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function bodyText(html: string): string {
  return clean(html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' '));
}

/** Massachusetts: the first table's rows (zone, sale start, available, limit) and the sold-out notice. */
export function maTable(html: string): Record<string, unknown> {
  const table = /<table[\s\S]*?<\/table>/i.exec(html)?.[0];
  if (!table) throw new Error('Massachusetts page has no table');
  const tbody = /<tbody[\s\S]*?<\/tbody>/i.exec(table)?.[0] ?? table;
  const zones: Record<string, string>[] = [];
  for (const tr of tbody.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = (tr.match(/<td[\s\S]*?<\/td>/gi) ?? []).map(clean);
    if (cells.length >= 4) zones.push({ zone: cells[0], saleStart: cells[1], availablePermits: cells[2], purchaseLimit: cells[3] });
  }
  if (!zones.length) throw new Error('Massachusetts table has no zone rows');
  const sold = /ZONES[^.]*SOLD OUT\./i.exec(bodyText(html));
  return { soldOutNotice: sold ? sold[0] : null, zones };
}

/** Maine: districts named in the "still available ... for WMDs 21-25 and 29" notice. */
export function meNotice(html: string): Record<string, unknown> {
  const body = html.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ');
  if (!/antlerless/i.test(body)) throw new Error('Maine page did not load (no antlerless permit text)');
  const notices: string[] = [];
  for (const m of body.matchAll(/<(p|li|h2|h3|h4|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = clean(m[2]);
    if (t.length > 400) continue;
    for (const s of t.split(/(?<=\.)\s+/)) {
      const now = /\b(still|currently|remain\w*)\b[^.]*available|available[^.]*\b(still|remain\w*)\b/i.test(s);
      if (now && /\bWMDs?\b/i.test(s) && !notices.includes(s)) notices.push(s);
    }
  }
  const wmds = new Set<string>();
  for (const n of notices) {
    const after = n.split(/\bWMDs?\b/i).slice(1).join(' ').split(/\ball\b|\bthrough(?:out)?\s+the\b|\bduring\b|\bon a\b/i)[0];
    for (const r of after.matchAll(/(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})|\b(\d{1,2}[a-z]?)\b/gi)) {
      if (r[1]) for (let i = +r[1]; i <= +r[2]; i++) wmds.add(String(i));
      else wmds.add(r[3].toUpperCase());
    }
  }
  return { notice: notices[0] ?? null, permits: [...wmds].map((wmd) => ({ wmd })) };
}

/** New Jersey: the Zone/Period Availability feed (JSON, sometimes wrapped in a <pre> by the renderer). */
export function njFeed(body: string): Record<string, unknown> {
  let text = body.trim();
  if (text.startsWith('<')) text = decodeEntities(/<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(text)?.[1] ?? clean(text));
  let data: { Data?: Record<string, unknown>[] };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`New Jersey feed is not JSON: ${text.slice(0, 80)}`);
  }
  const rows = (Array.isArray(data?.Data) ? data.Data : []).map((r) => ({
    key: [r.HuntCode, r.Season, r.Period].join('|'),
    species: r.SpeciesName,
    season: r.Season,
    zone: r.HuntZoneName,
    period: r.Period === 'N/A' ? '' : r.Period,
    available: r.LeftoverAvailable,
    updated: r.IndateTime,
  }));
  if (!rows.length) throw new Error('No permit rows in the New Jersey feed');
  return { rows };
}

const EXTRACT = { ma_table: maTable, me_notice: meNotice, nj_feed: njFeed };

/** One Apify-style dataset item read through ScrapingDog. */
export async function scrapeItem(env: Env, cfg: ScrapingDogConfig): Promise<Record<string, unknown>> {
  const read = EXTRACT[cfg.extract];
  if (!read) throw new Error(`Unknown ScrapingDog extractor "${cfg.extract}"`);
  return { url: cfg.url, ...read(await fetchViaScrapingDog(env, cfg)) };
}
