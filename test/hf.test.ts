import { describe, expect, it } from 'vitest';
import { splitWater, followMatches, parseStockDate, stockingsFromJson, stockingsFromTable, recentOnly, STOCKING_SEED } from '../src/hf/stocking';
import { extractTables } from '../src/parsers/table';
import { oddsAt, waterKey } from '../src/hf/tools';
import { chunkPage, cleanPoints, downloadRulebook, stateCode } from '../src/hf/data';
import { cleanHistory, planPrompt, VOICE } from '../src/hf/claude';
import { handleRpc } from '../src/hf/mcp';
import type { Env } from '../src/types';

describe('stocking reports', () => {
  it('reads dates in the formats states use', () => {
    expect(parseStockDate('2026-11-20')).toBe('2026-11-20');
    expect(parseStockDate('11/20/2026')).toBe('2026-11-20');
    expect(parseStockDate('Region11/27/2026')).toBe('2026-11-27');
    expect(parseStockDate('Friday 11/13', new Date('2026-11-28'))).toBe('2026-11-13');
    expect(parseStockDate('Friday 12/30', new Date('2027-01-05'))).toBe('2026-12-30');
    expect(parseStockDate('11/20/26')).toBe('2026-11-20');
    expect(parseStockDate('Nov. 20, 2026')).toBe('2026-11-20');
    expect(parseStockDate('Dec 3', new Date('2027-01-10'))).toBe('2026-12-03');
    expect(parseStockDate('soon')).toBeNull();
  });
  it('reads a stocking table', () => {
    const rows = stockingsFromTable(
      [
        ['Water Name', 'County', 'Species', 'Quantity', 'Stock Date'],
        ['Deer Creek Reservoir', 'Wasatch County', 'Rainbow Trout', '5,000', '11/18/2026'],
        ['', '', '', '', ''],
      ],
      { water: 'water', county: 'county', species: 'species', quantity: 'quantity', date: 'date' },
    );
    expect(rows).toEqual([{ water: 'Deer Creek Reservoir', county: 'Wasatch', species: 'Rainbow Trout', quantity: 5000, stocked_on: '2026-11-18' }]);
  });
  it('splits Washington-style packed water cells', () => {
    const cfg = { water: 'lake', waterRegex: '^(?<water>.+?)\\s*\\((?<code>[A-Z]{4})\\)\\s*(?<county>[A-Za-z .]+?)\\s+Region', countyCodes: {} };
    expect(splitWater('BATTLE GROUND LK (CLAR) Clark Region 5', cfg)).toEqual({ water: 'BATTLE GROUND LK', county: 'Clark' });
    expect(splitWater('Odd cell', cfg)).toEqual({ water: 'Odd cell', county: null });
  });
  it('reads json rows', () => {
    const rows = stockingsFromJson({ data: [{ w: 'Lake A', c: 'Placer', n: '200', d: '2026-11-01' }] }, { items: 'data', water: 'w', county: 'c', quantity: 'n', date: 'd', fixedSpecies: 'trout' });
    expect(rows[0]).toMatchObject({ water: 'Lake A', county: 'Placer', quantity: 200, species: 'trout' });
  });
  it('matches follows by water or county', () => {
    const s = { id: 1, state: 'UT', water: 'Deer Creek Reservoir', water_key: waterKey('Deer Creek Reservoir'), county: 'Wasatch', species: null, quantity: null, stocked_on: null, link_url: '' };
    expect(followMatches({ subscriber_id: 'a', state: 'UT', water_key: 'deer creek reservoir', county: '' }, s)).toBe(true);
    expect(followMatches({ subscriber_id: 'a', state: 'UT', water_key: 'deer creek', county: '' }, s)).toBe(true);
    expect(followMatches({ subscriber_id: 'a', state: 'UT', water_key: 'deer', county: '' }, s)).toBe(true);
    expect(followMatches({ subscriber_id: 'a', state: 'UT', water_key: 'strawberry', county: '' }, s)).toBe(false);
    expect(followMatches({ subscriber_id: 'a', state: 'UT', water_key: '*', county: 'wasatch' }, s)).toBe(true);
    expect(followMatches({ subscriber_id: 'a', state: 'ID', water_key: '*', county: 'Wasatch' }, s)).toBe(false);
  });
});

describe('draw odds', () => {
  const rows: [number | null, number, number][] = [[0, 100, 0], [3, 20, 5], [5, 4, 4]];
  it('gives odds at a point level from last draw', () => {
    expect(oddsAt(rows, 3).pct).toBe(25);
    expect(oddsAt(rows, 0).pct).toBe(0);
    expect(oddsAt(rows, 7).pct).toBe(100);
    expect(oddsAt(rows, 4).pct).toBeNull();
    expect(oddsAt([[null, 50, 5]], null).pct).toBe(10);
    expect(oddsAt(undefined, 2).pct).toBeNull();
  });
});

describe('data helpers', () => {
  it('normalizes states and points', () => {
    expect(stateCode('Colorado')).toBe('CO');
    expect(stateCode('wy')).toBe('WY');
    expect(stateCode('Narnia')).toBeNull();
    expect(cleanPoints([{ state: 'co', species: 'Elk', points: '4', residency: 'nr' }, { state: 'xx', species: 'elk', points: 1 }])).toEqual([
      { state: 'CO', species: 'elk', residency: 'nr', points: 4 },
    ]);
  });
  it('chunks rulebook pages', () => {
    const page = Array.from({ length: 60 }, (_, i) => `Line ${i} about legal shooting hours and blaze orange requirements.`).join('\n');
    const chunks = chunkPage(page);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 1500)).toBe(true);
  });
});

describe('desk', () => {
  it('never brands itself as AI', () => {
    expect(VOICE).toContain('Never call yourself an AI');
  });
  it('cleans chat history', () => {
    expect(cleanHistory([{ role: 'assistant', content: 'hi' }, { role: 'user', content: 'elk odds?' }])).toEqual([{ role: 'user', content: 'elk odds?' }]);
    expect(cleanHistory([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }])).toBeNull();
    expect(cleanHistory('nope')).toBeNull();
  });
  it('builds the planner prompt', () => {
    expect(planPrompt({ state: 'CO', species: 'elk', points: 3, residency: 'nr' })).toContain('Points: 3');
  });
});

describe('mcp server', () => {
  const env = {} as Env;
  it('initializes and lists read-only tools', async () => {
    const init = (await handleRpc(env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })) as { result: { serverInfo: { name: string } } };
    expect(init.result.serverInfo.name).toBe('horn-and-fin');
    const list = (await handleRpc(env, { jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toContain('get_draw_odds');
    expect(await handleRpc(env, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  });
  it('rejects unknown tools and bad states', async () => {
    const bad = (await handleRpc(env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'buy_tag' } })) as { error: { code: number } };
    expect(bad.error.code).toBe(-32602);
    const st = (await handleRpc(env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_draw_odds', arguments: { state: 'ZZ' } } })) as { result: { isError: boolean } };
    expect(st.result.isError).toBe(true);
  });
});

import { expandTerms } from '../src/hf/tools';
describe('rulebook search words', () => {
  it('maps everyday words to rulebook words', () => {
    expect(expandTerms(['orange', 'hat'])).toEqual(expect.arrayContaining(['daylight fluorescent', 'head covering', 'orange']));
  });
});

describe('stocking seed sources', () => {
  const cfg = (id: string) => JSON.parse(STOCKING_SEED.find((s) => s.id === id)!.config);
  it('reads the Idaho stocking API', () => {
    const rows = stockingsFromJson(
      { rows: [{ name: 'Filer Pond', loc: 'Twin Falls', n: '483', spp: 'Rainbow Trout - Triploid', stocked: '11/19/2026' }] },
      cfg('id-fish-stocking'),
    );
    expect(rows[0]).toEqual({ water: 'Filer Pond', county: 'Twin Falls', species: 'Rainbow Trout - Triploid', quantity: 483, stocked_on: '2026-11-19' });
  });
  it('reads the Oregon stocking schedule table', () => {
    const html = "<table><tr>\n                                                  <th id=\"view-field-planned-stocking-date-table-column\" class=\"views-field views-field-field-planned-stocking-date\" scope=\"col\">Week of</th>\n                                                  <th id=\"view-field-waterbody-name-table-column\" class=\"views-field views-field-field-waterbody-name\" scope=\"col\">Waterbody</th>\n                                                  <th id=\"view-field-zone-table-column\" class=\"views-field views-field-field-zone\" scope=\"col\">Zone/Office</th>\n                                                  <th id=\"view-field-scheduling-life-stage-table-column\" class=\"views-field views-field-field-scheduling-life-stage\" scope=\"col\">Legals</th>\n                                                  <th id=\"view-field-scheduling-life-stage-1-table-column\" class=\"views-field views-field-field-scheduling-life-stage-1\" scope=\"col\">Trophy</th>\n                                                  <th id=\"view-field-scheduling-life-stage-2-table-column\" class=\"views-field views-field-field-scheduling-life-stage-2\" scope=\"col\">Brood</th>\n                                                  <th id=\"view-field-scheduling-life-stage-3-table-column\" class=\"views-field views-field-field-scheduling-life-stage-3\" scope=\"col\">Fingerling</th>\n                                                  <th id=\"view-field-number-table-column\" class=\"views-field views-field-field-number\" scope=\"col\">Total</th>\n              </tr><tr>\n                                                                                        <td headers=\"view-field-planned-stocking-date-table-column\" class=\"views-field views-field-field-planned-stocking-date\"><time datetime=\"2026-11-23T12:00:00Z\" class=\"datetime\">Nov. 23, 2026</time>\n - <time datetime=\"2026-11-27T12:00:00Z\" class=\"datetime\">Nov. 27, 2026</time>\n          </td>\n                                                                                        <td headers=\"view-field-waterbody-name-table-column\" class=\"views-field views-field-field-waterbody-name\">WAVERLY LK          </td>\n                                                                                        <td headers=\"view-field-zone-table-column\" class=\"views-field views-field-field-zone\">Willamette / Corvallis          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-table-column\" class=\"views-field views-field-field-scheduling-life-stage\">1,000          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-1-table-column\" class=\"views-field views-field-field-scheduling-life-stage-1\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-2-table-column\" class=\"views-field views-field-field-scheduling-life-stage-2\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-3-table-column\" class=\"views-field views-field-field-scheduling-life-stage-3\">0          </td>\n                                                                                        <td headers=\"view-field-number-table-column\" class=\"views-field views-field-field-number\">1,000          </td>\n              </tr><tr>\n                                                                                        <td headers=\"view-field-planned-stocking-date-table-column\" class=\"views-field views-field-field-planned-stocking-date\"><time datetime=\"2026-11-23T12:00:00Z\" class=\"datetime\">Nov. 23, 2026</time>\n - <time datetime=\"2026-11-27T12:00:00Z\" class=\"datetime\">Nov. 27, 2026</time>\n          </td>\n                                                                                        <td headers=\"view-field-waterbody-name-table-column\" class=\"views-field views-field-field-waterbody-name\">TIMBER LINN LK          </td>\n                                                                                        <td headers=\"view-field-zone-table-column\" class=\"views-field views-field-field-zone\">Willamette / Corvallis          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-table-column\" class=\"views-field views-field-field-scheduling-life-stage\">1,000          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-1-table-column\" class=\"views-field views-field-field-scheduling-life-stage-1\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-2-table-column\" class=\"views-field views-field-field-scheduling-life-stage-2\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-3-table-column\" class=\"views-field views-field-field-scheduling-life-stage-3\">0          </td>\n                                                                                        <td headers=\"view-field-number-table-column\" class=\"views-field views-field-field-number\">1,000          </td>\n              </tr><tr>\n                                                                                        <td headers=\"view-field-planned-stocking-date-table-column\" class=\"views-field views-field-field-planned-stocking-date\"><time datetime=\"2026-11-23T12:00:00Z\" class=\"datetime\">Nov. 23, 2026</time>\n - <time datetime=\"2026-11-27T12:00:00Z\" class=\"datetime\">Nov. 27, 2026</time>\n          </td>\n                                                                                        <td headers=\"view-field-waterbody-name-table-column\" class=\"views-field views-field-field-waterbody-name\">WALTER WIRTH LK          </td>\n                                                                                        <td headers=\"view-field-zone-table-column\" class=\"views-field views-field-field-zone\">Willamette / Corvallis          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-table-column\" class=\"views-field views-field-field-scheduling-life-stage\">1,500          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-1-table-column\" class=\"views-field views-field-field-scheduling-life-stage-1\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-2-table-column\" class=\"views-field views-field-field-scheduling-life-stage-2\">0          </td>\n                                                                                        <td headers=\"view-field-scheduling-life-stage-3-table-column\" class=\"views-field views-field-field-scheduling-life-stage-3\">0          </td>\n                                                                                        <td headers=\"view-field-number-table-column\" class=\"views-field views-field-field-number\">1,500          </td>\n              </tr></table>";
    const c = cfg('or-trout-schedule');
    const table = extractTables(html).find((t) => t[0]?.join(' ').toLowerCase().includes(c.headerMatch.toLowerCase()))!;
    const rows = stockingsFromTable(table, c);
    expect(rows.length).toBe(3);
    expect(rows[0].water).toBe('WAVERLY LK');
    expect(rows[0].quantity).toBe(1000);
    expect(rows[0].stocked_on).toBe('2026-11-23');
  });
  it('reads the Utah stocking report and keeps recent rows only', () => {
    const html = '<table><tr><th>Water name</th><th>County</th><th>Species</th><th>Quantity</th><th>Average length</th><th>Date stocked</th></tr>' +
      '<tr><td>ACADEMY MILL RES</td><td>SANPETE</td><td>TIGER TROUT</td><td>3014</td><td>2.87</td><td>07/14/2026</td></tr>' +
      '<tr><td>FAIRMONT POND</td><td>SALT LAKE</td><td>RAINBOW</td><td>1200</td><td>10.1</td><td>11/24/2026</td></tr></table>';
    const c = cfg('ut-fish-stocking');
    const table = extractTables(html).find((t) => t[0]?.join(' ').toLowerCase().includes(c.headerMatch.toLowerCase()))!;
    const rows = recentOnly(stockingsFromTable(table, c), c, Date.parse('2026-11-28T00:00:00Z'));
    expect(rows).toEqual([{ water: 'FAIRMONT POND', county: 'SALT LAKE', species: 'RAINBOW', quantity: 1200, stocked_on: '2026-11-24' }]);
  });
  it('reads Montana ArcGIS records with epoch dates', () => {
    const rows = stockingsFromJson(
      { features: [{ attributes: { WATERBODY: 'Placid Lake', SPECIES: 'Westslope Cutthroat Trout', NUMFISH: 11900, PLANTDATE: 1790640000000 } }] },
      cfg('mt-fish-stocking'),
    );
    expect(rows[0]).toEqual({ water: 'Placid Lake', county: null, species: 'Westslope Cutthroat Trout', quantity: 11900, stocked_on: '2026-09-29' });
  });
  it('strips repeated column labels from the Colorado table', () => {
    const html = '<table><tr><th>Body of Water</th><th>Region</th><th>Report Date</th><th>Link</th></tr>' +
      '<tr><td>Carter Reservoir <span>BODY OF WATER</span></td><td>northeast <span>REGION</span></td><td>11/27/2026 <span>REPORT DATE</span></td><td>Atlas</td></tr>' +
      '<tr><td><span>Body of Water</span> Monument Lake</td><td><span>Region</span> southeast</td><td><span>Report Date</span> 11/27/2026</td><td>Atlas</td></tr></table>';
    const c = cfg('co-stocking-report');
    const table = extractTables(html).find((t) => t[0]?.join(' ').toLowerCase().includes(c.headerMatch.toLowerCase()))!;
    const rows = stockingsFromTable(table, c);
    expect(rows[0]).toMatchObject({ water: 'Carter Reservoir', species: 'Catchable trout', stocked_on: '2026-11-27' });
    expect(rows[1]).toMatchObject({ water: 'Monument Lake', stocked_on: '2026-11-27' });
  });
  it('reads the California planting schedule', () => {
    const html = '<table><tr><th>Week of Plant</th><th>Water Name</th><th>Counties</th><th>Species</th></tr>' +
      '<tr><td>11/30/2026-12/6/2026</td><td>Hollenbeck Park Lake <a>View Water Info</a></td><td>Los Angeles</td><td>Trout</td></tr></table>';
    const c = cfg('ca-fish-plants');
    const table = extractTables(html).find((t) => t[0]?.join(' ').toLowerCase().includes(c.headerMatch.toLowerCase()))!;
    expect(stockingsFromTable(table, c)[0]).toEqual({ water: 'Hollenbeck Park Lake', county: 'Los Angeles', species: 'Trout', quantity: null, stocked_on: '2026-11-30' });
  });
  it('reads the Virginia daily trout stocking table', () => {
    const html = '<table><tr><th>Date</th><th>County</th><th>Waterbody</th><th>Category</th><th>Species Stocked</th></tr>' +
      '<tr><td>November 24, 2026</td><td>Madison County</td><td>Rose River [Heritage Day Water]</td><td>A</td><td>Rainbow Trout</td></tr></table>';
    const c = cfg('va-trout-stocking');
    const table = extractTables(html).find((t) => t[0]?.join(' ').toLowerCase().includes(c.headerMatch.toLowerCase()))!;
    expect(stockingsFromTable(table, c)[0]).toEqual({ water: 'Rose River', county: 'Madison', species: 'Rainbow Trout', quantity: null, stocked_on: '2026-11-24' });
  });
  it('reads the Tennessee trout stocking report JSON', () => {
    const rows = stockingsFromJson(
      { data: [{ 'Stocking Date': '09/29/2026', Destination: 'DILLARD PONDS', Type: 'PONDS', County: 'GREENE', Region: '4', Species: 'RAINBOW' }] },
      cfg('tn-trout-stocking'),
    );
    expect(rows[0]).toEqual({ water: 'DILLARD PONDS', county: 'GREENE', species: 'RAINBOW', quantity: null, stocked_on: '2026-09-29' });
  });
});

describe('rulebook download fallback', () => {
  const pdf = new TextEncoder().encode('%PDF-1.7 test');
  const env = { USER_AGENT: 'test', BRIGHTDATA_API_KEY: 'k' } as unknown as Env;
  const fakeFetch = (direct: number, bd: { status: number; body: Uint8Array | string }) => {
    const calls: string[] = [];
    const f = (async (u: string, init?: RequestInit) => {
      calls.push(String(u));
      if (String(u).startsWith('https://api.brightdata.com/')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ zone: 'web_unlocker1', format: 'raw' });
        return new Response(bd.body, { status: bd.status });
      }
      return new Response(direct === 200 ? pdf : 'blocked', { status: direct });
    }) as unknown as typeof fetch;
    return { f, calls };
  };
  it('uses the state site when it answers', async () => {
    const { f, calls } = fakeFetch(200, { status: 200, body: pdf });
    expect((await downloadRulebook(env, 'https://x.gov/a.pdf', f)).via).toBe('direct');
    expect(calls).toHaveLength(1);
  });
  it('retries through Bright Data when the site blocks us', async () => {
    const { f, calls } = fakeFetch(403, { status: 200, body: pdf });
    expect((await downloadRulebook(env, 'https://x.gov/a.pdf', f)).via).toBe('brightdata');
    expect(calls).toHaveLength(2);
  });
  it('does not use Bright Data for a missing file', async () => {
    const { f, calls } = fakeFetch(404, { status: 200, body: pdf });
    await expect(downloadRulebook(env, 'https://x.gov/a.pdf', f)).rejects.toThrow('HTTP 404');
    expect(calls).toHaveLength(1);
  });
  it('reports a Bright Data failure with both errors', async () => {
    const { f } = fakeFetch(403, { status: 200, body: '<html>captcha</html>' });
    await expect(downloadRulebook(env, 'https://x.gov/a.pdf', f)).rejects.toThrow('HTTP 403; Bright Data returned a page');
  });
});
