import { allowedPdfUrl, fetchPdf, pdfItems } from './pdftext';
import { readPdfListings } from './parsers/brightdata';
import { dailyHealth } from './health';
import { readSource, runChecks } from './check';
import { OPENINGS, SEX_CHOICES, WEAPON_CHOICES } from './tagtype';
import { sendDigests, sendInstantAlerts, sendReminderConfirm, sendSignInLink, sendVerification } from './notify';
import { hfAdmin, hfRoute } from './hf/routes';
import { hfToolsJs } from './hf/widget';
import { importNextRulebook, syncListings } from './hf/data';
import { checkStocking, sendStockingAlerts } from './hf/stocking';
import { loadDeadlines, sendDeadlineReminders, upcomingDeadlines } from './reminders';
import { costsPage, loginPage, managePage, messagePage, paypalAdminPage, subscribersCsv, subscribersPage, type SubscriberRow } from './pages';
import { botPage, faviconSvg, homePage, llmsTxt, loadHomeData, privacyPage, PUBLIC_DELAY_DAYS, robotsTxt, sitemapXml, termsPage } from './site';
import { verifyTwilioSignature } from './twilio';
import {
  cancelSubscription,
  confirmApproval,
  connectWebhook,
  createPlan,
  expirePaidPlans,
  renewalReminders,
  handlePaypalEvent,
  loadPaypalSettings,
  paymentsReady,
  paypalEnv,
  paypalKeysSet,
  priceLabel,
  currentSale,
  verifyWebhook,
} from './paypal';
import type { AlertEvent, Env, Source, Subscriber } from './types';
import { costReport, costsPageBody } from './costs';
import { isIntro, json, normalizeEmail, normalizeUsPhone, nowIso, parseList, randomToken, SPECIES, STATES, textsEnabled } from './util';
import { widgetJs } from './widget';

const STATE_CODES = Object.keys(STATES);
const SIGNUPS_PER_IP_PER_HOUR = 5;

/** Origins allowed to call the API from a browser: our own site plus any site embedding the form. */
export function allowedOrigin(env: Env, origin: string | null): boolean {
  if (!origin) return false;
  let host = '';
  try { host = new URL(origin).hostname.replace(/^www\./, ''); } catch { return false; }
  const allowed = [new URL(env.SITE_URL).hostname, ...(env.EMBED_ORIGINS ?? '').split(',')]
    .map((h) => h.trim().replace(/^www\./, ''))
    .filter(Boolean);
  return allowed.includes(host);
}

function cors(env: Env, req: Request): Record<string, string> {
  const origin = req.headers.get('origin');
  return allowedOrigin(env, origin)
    ? { 'access-control-allow-origin': origin!, 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type', vary: 'origin' }
    : {};
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try { return (await req.json()) as Record<string, unknown>; } catch { return {}; }
}

async function byManageToken(env: Env, token: unknown): Promise<Subscriber | null> {
  if (typeof token !== 'string' || token.length < 20) return null;
  return env.DB.prepare('SELECT * FROM subscribers WHERE manage_token = ?').bind(token).first<Subscriber>();
}

const SESSION_COOKIE = 'lta_session';
const SESSION_DAYS = 180;

/** Shared per-IP limit for sign-ups and sign-in requests. Records the attempt. */
async function rateLimited(env: Env, req: Request): Promise<boolean> {
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM signup_log WHERE ip = ? AND created_at >= ?').bind(ip, hourAgo).first<{ n: number }>();
  if ((recent?.n ?? 0) >= SIGNUPS_PER_IP_PER_HOUR) return true;
  await env.DB.prepare('INSERT INTO signup_log (ip, created_at) VALUES (?, ?)').bind(ip, nowIso()).run();
  return false;
}

/** Confirmed subscribers get a sign-in link; unconfirmed ones get a fresh confirmation link. */
async function sendAccessEmail(env: Env, sub: Subscriber): Promise<void> {
  if (sub.verified_at) {
    await sendSignInLink(env, sub);
    return;
  }
  const verifyToken = randomToken();
  await env.DB.prepare('UPDATE subscribers SET verify_token = ? WHERE id = ?').bind(verifyToken, sub.id).run();
  await sendVerification(env, { ...sub, verify_token: verifyToken });
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function sessionCookie(token: string, url: URL): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${secure}`;
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', ...headers } });
}

async function signInRequest(env: Env, req: Request): Promise<Response> {
  const b = await body(req);
  const email = normalizeEmail(String(b.email ?? ''));
  if (!email) return json({ error: 'Enter a valid email address.' }, 400);
  if (await rateLimited(env, req)) return json({ error: 'Too many requests from here. Try again in an hour.' }, 429);
  const sub = await env.DB.prepare('SELECT * FROM subscribers WHERE email = ?').bind(email).first<Subscriber>();
  if (sub) await sendAccessEmail(env, sub);
  // Same answer whether or not the address is subscribed.
  return json({ ok: true });
}

async function subscribe(env: Env, req: Request): Promise<Response> {
  const h = cors(env, req);
  const b = await body(req);
  if (b.website) return json({ ok: true }, 200, h); // honeypot filled: pretend success
  const email = normalizeEmail(String(b.email ?? ''));
  if (!email) return json({ error: 'Enter a valid email address.' }, 400, h);

  if (await rateLimited(env, req)) return json({ error: 'Too many requests from here. Try again in an hour.' }, 429, h);

  const states = parseList(b.states, STATE_CODES, true);
  const species = parseList(b.species, SPECIES, false);
  // Field Kit deadline reminders sign up through here too, but get a Horn & Fin confirmation that turns
  // reminders on and lands back on the Field Kit instead of the paid tag alerts page.
  const forReminders = b.source === 'reminders';
  const existing = await env.DB.prepare('SELECT * FROM subscribers WHERE email = ?').bind(email).first<Subscriber>();
  if (existing && forReminders) {
    await sendReminderConfirm(env, existing);
    return json({ ok: true }, 200, h);
  }
  if (existing) {
    // Never change an existing account from an unauthenticated form. Confirmed subscribers get a
    // sign-in link instead; unconfirmed ones get a fresh confirmation link. The response is the same
    // either way, so the form never reveals who is subscribed.
    await sendAccessEmail(env, existing);
    return json({ ok: true }, 200, h);
  }
  const sub: Subscriber = {
    id: crypto.randomUUID(),
    email,
    phone: null,
    sms_consent_at: null,
    tier: 'free',
    states,
    species,
    verified_at: null,
    verify_token: randomToken(),
    manage_token: randomToken(),
    stripe_customer: null,
    stripe_sub: null,
    sms_stopped: 0,
    unsubscribed_at: null,
    created_at: nowIso(),
  };
  await env.DB.prepare(
    `INSERT INTO subscribers (id, email, tier, states, species, verify_token, manage_token, created_at) VALUES (?, ?, 'free', ?, ?, ?, ?, ?)`,
  )
    .bind(sub.id, sub.email, sub.states, sub.species, sub.verify_token, sub.manage_token, sub.created_at)
    .run();
  await (forReminders ? sendReminderConfirm(env, sub) : sendVerification(env, sub));
  return json({ ok: true }, 200, h);
}

async function verify(env: Env, url: URL): Promise<Response> {
  const token = url.searchParams.get('token') ?? '';
  const sub = token.length >= 20 ? await env.DB.prepare('SELECT * FROM subscribers WHERE verify_token = ?').bind(token).first<Subscriber>() : null;
  if (!sub) return messagePage(env, 'Link expired', 'That confirmation link is no longer valid. Sign up again on the <a href="/">home page</a> to get a fresh one.');
  const next = url.searchParams.get('next');
  await env.DB.prepare(
    `UPDATE subscribers SET verified_at = COALESCE(verified_at, ?), unsubscribed_at = NULL, verify_token = ?${next === 'reminders' ? ', deadline_reminders = 1' : ''} WHERE id = ?`,
  )
    .bind(nowIso(), randomToken(), sub.id)
    .run();
  // Field Kit sign-ups (free reminders, stocking alerts) go back to the Field Kit, not the paid alerts page.
  if (next === 'reminders') return Response.redirect('https://hornandfin.com/ultimate-hunting-fishing-resource/?reminders=confirmed#dates', 302);
  if (next === 'stocking') return Response.redirect('https://hornandfin.com/ultimate-hunting-fishing-resource/?stocking=confirmed#stocking', 302);
  return Response.redirect(`${env.API_URL}/manage?token=${encodeURIComponent(sub.manage_token)}&welcome=1`, 302);
}

async function unsubscribe(env: Env, url: URL, req: Request): Promise<Response> {
  const sub = await byManageToken(env, url.searchParams.get('token'));
  if (sub) await env.DB.prepare('UPDATE subscribers SET unsubscribed_at = ? WHERE id = ?').bind(nowIso(), sub.id).run();
  // Unsubscribing from everything also stops PayPal billing, so nobody pays for alerts they turned off.
  let note = '';
  if (sub?.paypal_sub && sub.tier === 'paid' && !sub.paid_until) {
    try {
      await cancelSubscription(env, sub, 'Unsubscribed from all Leftover Tag Alerts emails');
      note = ' Your PayPal subscription has been canceled too.';
    } catch {
      note = ` We couldn't cancel your PayPal subscription automatically. Cancel it in your PayPal account, or email ${env.CONTACT_EMAIL}.`;
    }
  }
  if (req.method === 'POST') return new Response(null, { status: 204 }); // one-click from mail clients
  return messagePage(env, 'Unsubscribed', `You won't get any more tag alerts.${note}`);
}

async function manageUpdate(env: Env, req: Request): Promise<Response> {
  const b = await body(req);
  const sub = await byManageToken(env, b.token);
  if (!sub) return json({ error: 'This link has expired.' }, 401);
  const states = parseList(b.states, STATE_CODES, true);
  const species = parseList(b.species, SPECIES, false);
  const allOrList = (v: unknown, allowed: readonly string[]) => {
    const list = parseList(v, [...allowed], false);
    return list.split(',').length === allowed.length ? '*' : list;
  };
  const openings = allOrList(b.openings, OPENINGS);
  const weapons = allOrList(b.weapons, WEAPON_CHOICES);
  const sexes = allOrList(b.sexes, SEX_CHOICES);
  const home = String(b.home_state ?? '').trim().toUpperCase();
  const homeState = STATE_CODES.includes(home) ? home : null;
  const pageAlerts = b.page_alerts === true ? 1 : 0;
  const reminders = b.deadline_reminders === false ? 0 : 1;
  let phone = sub.phone;
  let consentAt = sub.sms_consent_at;
  let stopped = sub.sms_stopped;
  if ((sub.tier === 'paid' || isIntro(env)) && textsEnabled(env) && b.phone !== undefined) {
    const raw = String(b.phone ?? '').trim();
    if (raw === '') { phone = null; consentAt = null; }
    else {
      phone = normalizeUsPhone(raw);
      if (!phone) return json({ error: 'Enter a 10-digit US cell number.' }, 400);
      if (b.sms_consent !== true) return json({ error: 'Check the box to agree to text alerts, or clear the number.' }, 400);
      if (!consentAt || phone !== sub.phone || stopped) { consentAt = nowIso(); stopped = 0; }
    }
  }
  await env.DB.prepare('UPDATE subscribers SET states = ?, species = ?, openings = ?, weapons = ?, sexes = ?, home_state = ?, page_alerts = ?, deadline_reminders = ?, phone = ?, sms_consent_at = ?, sms_stopped = ?, unsubscribed_at = NULL WHERE id = ?')
    .bind(states, species, openings, weapons, sexes, homeState, pageAlerts, reminders, phone, consentAt, stopped, sub.id)
    .run();
  return json({ ok: true });
}

async function smsInbound(env: Env, req: Request): Promise<Response> {
  const text = await req.text();
  const params = new URLSearchParams(text);
  if (env.TWILIO_AUTH_TOKEN) {
    const ok = await verifyTwilioSignature(`${env.API_URL}/api/sms/inbound`, params, req.headers.get('x-twilio-signature'), env.TWILIO_AUTH_TOKEN);
    if (!ok) return new Response('bad signature', { status: 403 });
  }
  const from = params.get('From') ?? '';
  const word = (params.get('Body') ?? '').trim().toUpperCase();
  if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'].includes(word)) {
    await env.DB.prepare('UPDATE subscribers SET sms_stopped = 1 WHERE phone = ?').bind(from).run();
  } else if (['START', 'UNSTOP', 'YES'].includes(word)) {
    await env.DB.prepare('UPDATE subscribers SET sms_stopped = 0 WHERE phone = ? AND sms_consent_at IS NOT NULL').bind(from).run();
  }
  // Twilio's built-in opt-out replies handle STOP/HELP wording; send no extra message.
  return new Response('<Response></Response>', { headers: { 'content-type': 'text/xml' } });
}

async function feed(env: Env, url: URL, req: Request): Promise<Response> {
  const state = (url.searchParams.get('state') ?? '').toUpperCase();
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 1), 100);
  const delayHours = PUBLIC_DELAY_DAYS * 24; // public feed lags a week so only paid alerts are useful
  const before = new Date(Date.now() - delayHours * 3600_000).toISOString();
  const q = STATES[state]
    ? env.DB.prepare('SELECT id, state, species, title, detail, link_url, created_at FROM events WHERE kind <> \'page_changed\' AND state = ? AND created_at <= ? ORDER BY created_at DESC LIMIT ?').bind(state, before, limit)
    : env.DB.prepare('SELECT id, state, species, title, detail, link_url, created_at FROM events WHERE kind <> \'page_changed\' AND created_at <= ? ORDER BY created_at DESC LIMIT ?').bind(before, limit);
  const { results } = await q.all<AlertEvent>();
  return json({ events: results, delay_hours: delayHours }, 200, { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
}

/** Signed-in owner (ADMIN_EMAILS) using the same sign-in link as subscribers. */
function isOwner(env: Env, sub: Subscriber | null): boolean {
  if (!sub || !sub.verified_at) return false;
  const owners = (env.ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return owners.includes(sub.email.toLowerCase());
}

/** Current price and whether paid plans are switched on, from the PayPal settings saved in D1. */
async function withPricing(env: Env): Promise<Env> {
  try {
    const s = await loadPaypalSettings(env);
    const interval = s.price ? s.interval : env.PAID_INTERVAL;
    const sale = currentSale(s);
    return {
      ...env,
      PAID_PRICE_LABEL: priceLabel(s.price, interval, env.PAID_PRICE_LABEL),
      PAID_INTERVAL: interval ?? 'year',
      PAYMENTS_READY: !isIntro(env) && paymentsReady(env, s),
      PAYPAL_PLAN_ID: sale ? sale.planId : s.plan_id,
      SALE_PRICE: sale?.price,
      SALE_ENDS: sale?.ends,
    };
  } catch {
    return { ...env, PAYMENTS_READY: false };
  }
}

/** The owner can test PayPal in sandbox mode before paid plans open to the public. */
function ownerSandboxTest(env: Env, sub: Subscriber | null): boolean {
  return isOwner(env, sub) && paypalEnv(env) === 'sandbox' && paypalKeysSet(env) && !!env.PAYPAL_PLAN_ID;
}

/** Owner form posts must come from this site (the session cookie is SameSite=Lax; this is a second check). */
function sameOrigin(env: Env, req: Request): boolean {
  const origin = req.headers.get('origin');
  try {
    return !!origin && new URL(origin).host === new URL(env.SITE_URL).host;
  } catch {
    return false;
  }
}

function isAdmin(env: Env, req: Request): boolean {
  const auth = req.headers.get('authorization') ?? '';
  return !!env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
}

export default {
  async fetch(req: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = await withPricing(rawEnv);
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (url.hostname.startsWith('www.')) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }

    if (path === '/internal/run-checks' && req.method === 'POST') return internalRunChecks(env, req);
    if (path === '/mcp') return (await hfRoute(env, req, url, path, {}))!;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, req) });
    if (path.startsWith('/api/hf/')) return (await hfRoute(env, req, url, path, cors(env, req)))!;
    if (path === '/widget.js') return widgetJs(env);
    if (path === '/hf-tools.js') return hfToolsJs(env);
    if (path === '/api/subscribe' && req.method === 'POST') return subscribe(env, req);
    if (path === '/api/verify') return verify(env, url);
    if (path === '/api/unsubscribe') return unsubscribe(env, url, req);
    if (path === '/api/feed') return feed(env, url, req);
    if (path === '/api/deadlines') {
      const list = await upcomingDeadlines(env, { state: url.searchParams.get('state')?.toUpperCase() || undefined, species: url.searchParams.get('species') || undefined });
      return json({ deadlines: list }, 200, { 'cache-control': 'public, max-age=900', 'access-control-allow-origin': '*' });
    }
    if (path === '/api/manage' && req.method === 'POST') return manageUpdate(env, req);
    if (path === '/api/sms/inbound' && req.method === 'POST') return smsInbound(env, req);

    if (path === '/login') {
      if (await byManageToken(env, readCookie(req, SESSION_COOKIE))) return redirect('/manage');
      return loginPage(env);
    }
    if (path === '/api/login' && req.method === 'POST') return signInRequest(env, req);
    if (path === '/logout') {
      return redirect('/', { 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` });
    }

    if (path === '/manage') {
      const linkToken = url.searchParams.get('token');
      if (linkToken) {
        // Arrived from an email link: remember the browser, then drop the token from the address bar.
        const sub = await byManageToken(env, linkToken);
        if (!sub) return messagePage(env, 'Link expired', 'That link is no longer valid. <a href="/login">Sign in</a> to get a new one.');
        const clean = new URLSearchParams(url.searchParams);
        clean.delete('token');
        const qs = clean.toString();
        return redirect(`/manage${qs ? `?${qs}` : ''}`, { 'set-cookie': sessionCookie(sub.manage_token, url) });
      }
      const sub = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!sub) return redirect('/login');
      return managePage(env, sub, {
        welcome: url.searchParams.has('welcome'),
        upgraded: url.searchParams.has('upgraded'),
        saved: url.searchParams.has('saved'),
        owner: isOwner(env, sub),
        paypal: (env.PAYMENTS_READY || ownerSandboxTest(env, sub)) && env.PAYPAL_CLIENT_ID && env.PAYPAL_PLAN_ID ? { clientId: env.PAYPAL_CLIENT_ID, planId: env.PAYPAL_PLAN_ID } : undefined,
      });
    }

    if ((path === '/api/paypal/approved' || path === '/api/paypal/cancel') && req.method === 'POST') {
      const b = await body(req);
      const sub = await byManageToken(env, b.token);
      if (!sub) return json({ error: 'This link has expired.' }, 401);
      try {
        if (path === '/api/paypal/approved') {
          if (!env.PAYMENTS_READY && !ownerSandboxTest(env, sub)) return json({ error: 'Paid plans are not open yet.' }, 400);
          await confirmApproval(env, sub, String(b.subscriptionID ?? ''));
          return json({ ok: true });
        }
        const until = await cancelSubscription(env, sub);
        return json({ ok: true, paidUntil: until });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'PayPal is unavailable right now. Try again in a few minutes.' }, 503);
      }
    }

    if (path === '/api/paypal/webhook' && req.method === 'POST') {
      const raw = await req.text();
      if (!paypalKeysSet(env) || !(await verifyWebhook(env, req.headers, raw).catch(() => false))) {
        return new Response('bad signature', { status: 400 });
      }
      await handlePaypalEvent(env, JSON.parse(raw));
      return json({ received: true });
    }

    if (path.startsWith('/admin/paypal')) {
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      let notice = '';
      let error = '';
      if (req.method === 'POST') {
        if (!sameOrigin(env, req)) return new Response('forbidden', { status: 403 });
        const form = await req.formData();
        try {
          if (path === '/admin/paypal/plan') {
            const salePrice = String(form.get('sale_price') ?? '').trim();
            const saleEnds = String(form.get('sale_ends') ?? '').trim();
            const s = await createPlan(env, String(form.get('price') ?? '').trim(), String(form.get('interval') ?? 'year'), salePrice ? { price: salePrice, ends: saleEnds } : undefined);
            notice = s.sale_plan_id
              ? `Plans created: $${s.sale_price} for the first ${s.interval}, then $${s.price}/${s.interval}, for sign-ups before ${s.sale_ends}. After that, new sign-ups pay $${s.price}/${s.interval}.`
              : `New plan created at $${s.price}/${s.interval}. New sign-ups pay this price; current subscribers keep theirs.`;
          } else if (path === '/admin/paypal/webhook') {
            await connectWebhook(env);
            notice = 'PayPal is connected to this site.';
          }
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }
      const s = await loadPaypalSettings(env);
      const counts = await env.DB.prepare(
        `SELECT COUNT(*) AS n, SUM(paid_until IS NOT NULL) AS canceling FROM subscribers WHERE tier = 'paid' AND unsubscribed_at IS NULL`,
      ).first<{ n: number; canceling: number | null }>();
      return paypalAdminPage(env, {
        mode: paypalEnv(env),
        keys: paypalKeysSet(env),
        settings: s,
        intro: isIntro(env),
        ready: paymentsReady(env, s),
        paid: counts?.n ?? 0,
        canceling: counts?.canceling ?? 0,
        notice,
        error,
      });
    }

    if (path === '/admin/subscribers' || path === '/admin/subscribers.csv') {
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const { results } = await env.DB.prepare(
        `SELECT email, states, species, openings, weapons, sexes, home_state, phone, sms_consent_at, verified_at, unsubscribed_at, created_at
         FROM subscribers ORDER BY created_at DESC`,
      ).all<SubscriberRow>();
      const res = path.endsWith('.csv') ? subscribersCsv(results) : subscribersPage(env, results);
      res.headers.set('cache-control', 'no-store');
      return res;
    }

    if (path === '/health') {
      // For an uptime monitor: 200 when the site is up and state checks ran in the last hour, else 503.
      try {
        const row = await env.DB.prepare('SELECT MAX(last_checked) AS last FROM sources WHERE active = 1').first<{ last: string | null }>();
        const ageMin = row?.last ? Math.round((Date.now() - new Date(row.last).getTime()) / 60000) : null;
        const ok = ageMin !== null && ageMin <= 60;
        return json(
          { ok, last_state_check_minutes_ago: ageMin, problem: ok ? null : 'State checks have not run in the last hour' },
          ok ? 200 : 503,
          { 'cache-control': 'no-store' },
        );
      } catch {
        return json({ ok: false, problem: 'Database unavailable' }, 503, { 'cache-control': 'no-store' });
      }
    }

    if (path === '/admin/source-preview') {
      // Owner tool: read a source now without saving. Optional overrides let a new source be tried
      // before it is added: url, parser, format, config (JSON).
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const q = url.searchParams;
      const base = (await env.DB.prepare('SELECT * FROM sources WHERE id = ?').bind(q.get('id') ?? '').first<Source>()) ?? ({
        id: 'preview', state: 'XX', name: 'Preview', url: '', link_url: null, format: 'html', parser: 'change', parser_config: null,
        species: null, check_minutes: 60, season_start: null, season_end: null, notes: null, active: 0, last_hash: null,
        last_checked: null, last_changed: null, last_status: null, fail_count: 0, last_error: null, opening: 'leftover', rush: null,
      } as unknown as Source);
      const src = {
        ...base,
        url: q.get('url') ?? base.url,
        parser: (q.get('parser') ?? base.parser) as Source['parser'],
        format: q.get('format') ?? base.format,
        parser_config: q.get('config') ?? base.parser_config,
      } as Source;
      try {
        const { status, parsed } = await readSource(env, src);
        const l = parsed.listings ?? [];
        return json({ status, hash: parsed.hash, count: l.length, sample: l.slice(0, 40) });
      } catch (err) {
        return json({ error: String(err instanceof Error ? err.message : err) }, 502);
      }
    }

    if (path === '/admin/costs' || path === '/admin/costs.json') {
      // Owner page: what each state costs to watch and what the price needs to be to break even.
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const days = Math.min(Math.max(parseInt(url.searchParams.get('days') ?? '30', 10) || 30, 1), 90);
      const report = await costReport(env, days);
      const res = path.endsWith('.json') ? json(report) : costsPage(env, costsPageBody(report));
      res.headers.set('cache-control', 'no-store');
      return res;
    }

    if (path === '/admin/health-report') {
      // Owner tool: send the daily source health email now (sends nothing when every source is fine).
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const n = await dailyHealth(env);
      return json({ sources_needing_attention: n, emailed: n > 0 });
    }

    if (path === '/admin/bd-pending') {
      // Owner tool: show Bright Data's raw answer for a source's pending run.
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const id = url.searchParams.get('id') ?? '';
      const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(`bd:${id}:pending`).first<{ value: string }>();
      if (!row) return json({ error: 'no pending run' });
      const out: Record<string, unknown> = { run: row.value };
      for (const q of ['', '&format=json']) {
        const r = await fetch(`https://api.brightdata.com/dca/dataset?id=${encodeURIComponent(row.value)}${q}`, {
          headers: { authorization: `Bearer ${env.BRIGHTDATA_API_KEY}`, 'content-type': 'application/json' },
        });
        out[q || 'plain'] = { status: r.status, body: (await r.text()).slice(0, 1500) };
      }
      return json(out);
    }

    if (path === '/admin/pdf-items') {
      // Owner tool: show the text pieces the site reads from a state PDF (to build and debug PDF readers).
      const me = await byManageToken(env, readCookie(req, SESSION_COOKIE));
      if (!me) return redirect('/login');
      if (!isOwner(env, me)) return new Response('not found', { status: 404 });
      const target = allowedPdfUrl(url.searchParams.get('url') ?? '');
      if (!target) return json({ error: 'Only state agency PDF hosts are allowed.' }, 400);
      try {
        const bytes = await fetchPdf(target, env.USER_AGENT);
        if (url.searchParams.get('reader') === 'arizona') {
          const listings = await readPdfListings('arizona', bytes);
          return json({ count: listings.length, listings });
        }
        const items = await pdfItems(bytes);
        return json({ count: items.length, items });
      } catch (err) {
        return json({ error: String(err instanceof Error ? err.message : err) }, 502);
      }
    }

    if (path.startsWith('/admin')) {
      if (!isAdmin(env, req)) return new Response('not found', { status: 404 });
      if (path === '/admin/sources') {
        const { results } = await env.DB.prepare(
          'SELECT id, state, name, active, parser, last_checked, last_changed, last_status, fail_count, last_error FROM sources ORDER BY state, id',
        ).all<Source>();
        return json({ sources: results });
      }
      if (path.startsWith('/admin/hf/')) {
        const r = await hfAdmin(env, req, url, path);
        if (r) return r;
      }
      if (path === '/admin/deadlines' && req.method === 'POST') {
        return json(await loadDeadlines(env, (await req.json()) as { deadlines?: [] }));
      }
      if (path === '/admin/reminders/preview') {
        return json(await sendDeadlineReminders({ ...env, REMINDERS_LIVE: 'false' }, url.searchParams.get('date') ?? undefined));
      }
      if (path === '/admin/check' && req.method === 'POST') {
        const result = await runChecks(env, url.searchParams.get('id') ?? undefined);
        ctx.waitUntil(sendInstantAlerts(env));
        return json(result);
      }
      if (path === '/admin/stats') {
        const s = await env.DB.prepare(
          `SELECT tier, COUNT(*) AS n, SUM(verified_at IS NOT NULL AND unsubscribed_at IS NULL) AS active FROM subscribers GROUP BY tier`,
        ).all();
        return json({ subscribers: s.results });
      }
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/') return homePage(env, await loadHomeData(env));
      if (path === '/privacy') return privacyPage(env);
      if (path === '/terms') return termsPage(env);
      if (path === '/bot') return botPage(env);
      if (path === '/robots.txt') return robotsTxt(env);
      if (path === '/llms.txt') return llmsTxt(env, await loadHomeData(env));
      if (path === '/sitemap.xml') return sitemapXml(env);
      if (path === '/favicon.svg' || path === '/favicon.ico') return faviconSvg();
    }
    const notFound = messagePage(env, 'Page not found', 'There\'s nothing at this address.');
    return new Response(notFound.body, { status: 404, headers: notFound.headers });
  },

  async scheduled(event: ScheduledController, rawEnv: Env, ctx: ExecutionContext): Promise<void> {
    const env = await withPricing(rawEnv);
    if (event.cron === '30 14 * * *') {
      ctx.waitUntil(
        expirePaidPlans(env)
          .then((n) => n && console.log(`paid plans ended: ${n}`))
          .then(() => dailyHealth(env))
          .then((n) => n && console.log(`sources needing attention: ${n}`))
          .then(() => renewalReminders(env))
          .then((n) => n && console.log(`renewal reminders sent: ${n}`))
          .then(() => sendDigests(env))
          .then((n) => console.log(`digests sent: ${n}`))
          .then(() => syncListings(env))
          .then((r) => console.log(`listings synced: ${r.listings}${r.error ? ` (error: ${r.error})` : ''}`))
          .then(() => sendDeadlineReminders(env))
          .then((r) => console.log(`deadline reminders: ${r.emails} emails, ${r.sms} texts${r.dryRun ? ' (dry run)' : ''}`)),
      );
      return;
    }
    // Scheduled runs can start in a data center anywhere in the world, and some state sites refuse
    // visitors from outside the US. Hand the checks to this Worker's request handler, which runs in
    // the US (see [placement] in wrangler.toml); run them here only if that hand-off fails.
    if (await runChecksInUs(env)) return;
    // Tag checks and alerts first: nothing after them (stocking, rulebook imports) can hold them up.
    const result = await runChecks(env);
    const sent = await sendInstantAlerts(env);
    console.log(`checked ${result.checked} sources, ${result.events} new events, ${sent.emails} emails, ${sent.sms} texts`);
    await stockingRun(env);
  },
};

const RUN_TOKEN_KEY = 'internal:run-token';

/** Ask the US-placed copy of this Worker to run the checks. True when it did. */
async function runChecksInUs(env: Env): Promise<boolean> {
  if (!env.SELF) return false;
  try {
    const token = randomToken(24);
    await env.DB.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
      .bind(RUN_TOKEN_KEY, token, nowIso())
      .run();
    const res = await env.SELF.fetch('https://internal/internal/run-checks', { method: 'POST', headers: { 'x-run-token': token } });
    const body = await res.text();
    console.log(`checks ran in the US-placed handler: ${res.status} ${body.slice(0, 200)}`);
    return res.ok;
  } catch (err) {
    console.error('US hand-off failed, checking here instead', err);
    return false;
  }
}

/** The scheduled job's hand-off. Only a one-time token the job just stored in the database opens it. */
async function internalRunChecks(env: Env, req: Request): Promise<Response> {
  const given = req.headers.get('x-run-token') ?? '';
  const row = await env.DB.prepare('SELECT value, updated_at FROM settings WHERE key = ?').bind(RUN_TOKEN_KEY).first<{ value: string; updated_at: string }>();
  const fresh = row && Date.now() - new Date(row.updated_at).getTime() < 120_000;
  if (!given || !row || !fresh || given !== row.value) return new Response('Not found', { status: 404 });
  await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(RUN_TOKEN_KEY).run();
  // Tag checks and alerts first: nothing after them (stocking, rulebook imports) can hold them up.
  const result = await runChecks(env);
  const sent = await sendInstantAlerts(env);
  const placed = req.headers.get('cf-placement') ?? 'unknown';
  console.log(`[${placed}] checked ${result.checked} sources, ${result.events} new events, ${sent.emails} emails, ${sent.sms} texts`);
  await stockingRun(env);
  return Response.json({ placed, ...result, emails: sent.emails, sms: sent.sms });
}

/** Trout stocking reports (each source has its own interval), then any alerts for new stockings, then one rulebook
 *  import. Runs after the tag checks, so a crash here (a rulebook too big for memory, say) can't stop them. */
async function stockingRun(env: Env): Promise<void> {
  try {
    // First run after setup: copy the listings now instead of waiting for the morning job.
    const have = await env.DB.prepare('SELECT COUNT(*) AS n FROM hf_listings').first<{ n: number }>().catch(() => null);
    if (have && have.n === 0) console.log('listings first sync', JSON.stringify(await syncListings(env)));
    const r = await checkStocking(env);
    if (r.checked) console.log(`stocking: ${r.checked} reports read, ${r.added} new rows${r.errors.length ? `, errors: ${r.errors.join('; ')}` : ''}`);
    if (r.added) {
      const sent = await sendStockingAlerts(env);
      console.log(`stocking alerts: ${sent.emails} emails, ${sent.sms} texts${sent.dryRun ? ' (dry run)' : ''}`);
    }
  } catch (err) {
    console.error('stocking run failed', err);
  }
  // Last, because a big rulebook can use enough memory to end the whole run.
  const book = await importNextRulebook(env).catch((err) => `rulebook import crashed: ${err}`);
  if (book) console.log(`rulebook: ${book}`);
}
