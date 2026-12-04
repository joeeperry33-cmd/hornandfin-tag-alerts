import puppeteer from '@cloudflare/puppeteer';
import type { Env } from './types';

// Runs inside the page (kept as text so the Worker's type check doesn't need browser types).
const VIEWER_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Full-size pages only (thumbnails have no text layer).
  const pages = () => Array.from(document.querySelectorAll('.react-pdf__Page[data-page-number]')).filter((p) => !p.closest('[class*=humbnail]'));
  // Page count: distinct numbers on the "Jump to page N" buttons (the viewer can show more than one set).
  const pageCount = () => {
    const nums = new Set();
    document.querySelectorAll('button[aria-label^="Jump to page"]').forEach((b) => {
      const m = /(\\d+)/.exec(b.getAttribute('aria-label') || '');
      if (m) nums.add(m[1]);
    });
    pages().forEach((p) => nums.add(String(p.dataset.pageNumber)));
    return nums.size;
  };
  // Let every page appear (the viewer may add pages as it scrolls), then read each one.
  const got = new Map();
  for (let round = 0; round < 3; round++) {
    for (const p of pages()) {
      const n = Number(p.dataset.pageNumber);
      if (got.has(n)) continue;
      p.scrollIntoView();
      for (let t = 0; t < 40; t++) {
        const layer = p.querySelector('.textLayer');
        if (layer && layer.innerText.trim()) break;
        await sleep(250);
      }
      const txt = (p.querySelector('.textLayer') || {}).innerText || '';
      if (txt.trim()) got.set(n, txt);
    }
    if (got.size >= Math.max(pageCount(), 1)) break;
    // Pages the viewer hasn't drawn yet: use its "Jump to page N" buttons to bring them in.
    for (const b of document.querySelectorAll('button[aria-label^="Jump to page"]')) {
      const m = /(\\d+)/.exec(b.getAttribute('aria-label') || '');
      if (m && !got.has(Number(m[1]))) { b.click(); await sleep(1500); }
    }
  }
  return { pages: pageCount(), read: got.size, text: [...got.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]).join('\\n') };
})()`;

/**
 * Read a list that a state serves only through a PDF viewer (Colorado's leftover list on CPW's
 * Widen file viewer), using Cloudflare's own cloud browser (Browser Run, included in Workers Paid:
 * 10 browser hours a month). Opens the page like a visitor, shows each PDF page so its text loads,
 * and returns the text the viewer drew, one line per text line.
 */
export async function readPdfViewerText(env: Env, url: string): Promise<string> {
  if (!env.BROWSER) throw new Error('Cloud browser binding (BROWSER) is not set up');
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1600 });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForSelector('.react-pdf__Page[data-page-number] .textLayer', { timeout: 45_000 });
    const text = (await page.evaluate(VIEWER_SCRIPT)) as { pages: number; read: number; text: string };
    if (text.read < text.pages) throw new Error(`Cloud browser read ${text.read} of ${text.pages} pages`);
    return text.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n');
  } finally {
    await browser.close();
  }
}
