// api/_lib/push.js
// Shared helpers for the push notification endpoints.
// Files inside folders prefixed with "_" are NOT exposed as Vercel functions.

import webpush from 'web-push';
import { Redis } from '@upstash/redis';
import { Client as QStashClient } from '@upstash/qstash';

export const SUB_TTL = 60 * 60 * 24 * 90; // 90 days
export const SENT_TTL = 60 * 60 * 24 * 3; // dedupe keys live 3 days
export const CRON_EXPRESSION = process.env.PUSH_CRON || '*/5 * * * *';
export const CRON_SCHEDULE_ID = 'jarvis-push-cron';
// Bump this to force the cron schedule to be re-created on the next sync
export const CRON_VERSION = 'v1';

export const keys = {
  sub: (userId) => `push:sub:${userId}`,
  data: (userId) => `push:data:${userId}`,
  dead: (userId) => `push:dead:${userId}`,
  sent: (userId, key) => `push:sent:${userId}:${key}`,
  log: (userId) => `push:log:${userId}`,
  users: 'push:users',
  cronFlag: `push:cron:${CRON_VERSION}`,
};

export function getRedis() {
  return new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
}

export function getQStash(baseUrl = process.env.QSTASH_URL || undefined) {
  const token = process.env.QSTASH_TOKEN;
  return new QStashClient({ token, ...(baseUrl ? { baseUrl } : {}) });
}

// QStash accounts live in one region; calling the wrong regional endpoint fails
// with "user ... not found in this region". Try the configured URL first, then
// every known region, and remember the one that works.
const QSTASH_REGION_URLS = [
  'https://qstash-us-east-1.upstash.io',
  'https://qstash-eu-central-1.upstash.io',
  'https://qstash.upstash.io',
];
const QSTASH_URL_CACHE_KEY = 'push:qstash:baseUrl';

export async function withQStash(redis, fn) {
  let cached = null;
  try { cached = await redis.get(QSTASH_URL_CACHE_KEY); } catch { /* ignore */ }
  const candidates = [...new Set([cached, process.env.QSTASH_URL, ...QSTASH_REGION_URLS].filter(Boolean))];

  let lastErr;
  for (const baseUrl of candidates) {
    try {
      const result = await fn(getQStash(baseUrl));
      if (baseUrl !== cached) {
        console.log(`[push] Using QStash endpoint ${baseUrl}`);
        try { await redis.set(QSTASH_URL_CACHE_KEY, baseUrl, { ex: 60 * 60 * 24 * 30 }); } catch { /* ignore */ }
      }
      return result;
    } catch (err) {
      lastErr = err;
      if (!/not found in this region|wrong region|region/i.test(String(err?.message || err))) throw err;
      console.warn(`[push] QStash region mismatch at ${baseUrl}, trying next`);
    }
  }
  throw lastErr;
}

export function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body;
}

export function getBaseUrl(req) {
  if (process.env.APP_URL && !process.env.APP_URL.includes('tu-proyecto')) {
    return process.env.APP_URL.replace(/\/$/, '');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return `${proto}://${host}`;
}

/** Creates (or updates) the QStash schedule that calls /api/push/cron. */
export async function ensureCronSchedule(req, redis, { force = false } = {}) {
  if (!process.env.QSTASH_TOKEN) return { ok: false, reason: 'QSTASH_TOKEN missing' };
  if (!force && await redis.get(keys.cronFlag)) return { ok: true, cached: true };

  const baseUrl = getBaseUrl(req);
  if (/localhost|127\.0\.0\.1/.test(baseUrl)) {
    return { ok: false, reason: 'Cannot schedule cron to localhost' };
  }
  const destination = `${baseUrl}/api/push/cron`;

  await withQStash(redis, (qstash) => qstash.schedules.create({
    destination,
    cron: CRON_EXPRESSION,
    scheduleId: CRON_SCHEDULE_ID, // same id → updates instead of duplicating
    method: 'POST',
    retries: 0, // the next tick acts as the retry
  }));
  // Re-check weekly in case the schedule was removed from the console
  await redis.set(keys.cronFlag, destination, { ex: 60 * 60 * 24 * 7 });
  console.log(`[push] QStash cron schedule ready → ${destination} (${CRON_EXPRESSION})`);
  return { ok: true, destination };
}

let vapidReady = false;
export function initVapid() {
  if (vapidReady) return;
  webpush.setVapidDetails(
    `mailto:${process.env.VAPID_EMAIL || 'jarvis@example.com'}`,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  vapidReady = true;
}

/**
 * Sends one push to a user, deduplicated by `dedupeKey`.
 * Returns 'sent' | 'duplicate' | 'no-subscription' | 'expired'.
 * Throws on unexpected errors (after releasing the dedupe lock).
 */
/** Keeps the last 40 send attempts per user, shown in the app's diagnostics. */
async function logSend(redis, userId, entry) {
  try {
    const k = keys.log(userId);
    await redis.lpush(k, JSON.stringify({ t: Date.now(), ...entry }));
    await redis.ltrim(k, 0, 39);
    await redis.expire(k, 60 * 60 * 24 * 7);
  } catch { /* logging must never break sending */ }
}

export async function sendPushToUser(redis, userId, dedupeKey, payload, source = 'unknown') {
  const result = await sendPushInner(redis, userId, dedupeKey, payload).catch(async (err) => {
    await logSend(redis, userId, { key: dedupeKey, source, result: `error ${err?.statusCode || ''}`.trim(), body: payload.body });
    throw err;
  });
  if (result !== 'duplicate') {
    await logSend(redis, userId, { key: dedupeKey, source, result, body: payload.body });
  }
  return result;
}

async function sendPushInner(redis, userId, dedupeKey, payload) {
  const subRaw = await redis.get(keys.sub(userId));
  if (!subRaw) return 'no-subscription';
  const subscription = typeof subRaw === 'string' ? JSON.parse(subRaw) : subRaw;

  // Atomic lock: only the first caller (QStash message or cron) sends it
  const lockKey = keys.sent(userId, dedupeKey);
  const acquired = await redis.set(lockKey, Date.now(), { nx: true, ex: SENT_TTL });
  if (!acquired) return 'duplicate';

  try {
    initVapid();
    // urgency 'high' → APNs priority 10: delivered immediately even when the
    // iPhone is locked / in low power, instead of at a "convenient" time.
    await webpush.sendNotification(subscription, JSON.stringify(payload), {
      TTL: 60 * 60 * 6,
      urgency: 'high',
    });
    return 'sent';
  } catch (err) {
    if (err.statusCode === 410 || err.statusCode === 404) {
      // The browser invalidated this subscription. Remember its endpoint so the
      // client knows to create a fresh one instead of re-sending the dead one.
      console.warn(`[push] Subscription expired for ${userId}, removing`);
      await redis.del(keys.sub(userId));
      await redis.set(keys.dead(userId), subscription.endpoint, { ex: SUB_TTL });
      return 'expired';
    }
    // Let a later attempt retry this reminder
    await redis.del(lockKey);
    throw err;
  }
}

// ── Reminder text ────────────────────────────────────────────────────────────

function formatLead(minutes) {
  if (minutes >= 1440) {
    const d = Math.round(minutes / 1440);
    return d === 1 ? '1 día' : `${d} días`;
  }
  if (minutes >= 60) {
    const h = Math.round(minutes / 60);
    return h === 1 ? '1 hora' : `${h} horas`;
  }
  return `${minutes} minutos`;
}

function formatTime(dateMs, timeZone) {
  try {
    return new Date(dateMs).toLocaleTimeString('es-MX', {
      hour: '2-digit', minute: '2-digit', hour12: true,
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return new Date(dateMs).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hour12: true });
  }
}

/**
 * Builds the notification payload. `kind` is 'advance' or 'now'.
 * `tag` matches the in-app notification tag so the OS replaces instead of duplicating.
 */
export function buildPayload({ title, location, startMs, minutes, kind, tag, eventId, timeZone }) {
  const timeStr = formatTime(startMs, timeZone);
  const where = location ? ` en ${location}` : '';
  const body = kind === 'now'
    ? `🔔 "${title}" está comenzando ahora${where}.`
    : `⏰ "${title}" comienza en ${formatLead(minutes)} (${timeStr})${where}.`;

  return {
    title: 'Jarvis 🤖 — Recordatorio',
    body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag,
    data: { url: '/', eventId },
  };
}

// ── Time zone helpers (no dependencies) ──────────────────────────────────────

function tzParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = parseInt(p.value, 10);
  }
  return out;
}

function tzOffsetMs(ms, timeZone) {
  const p = tzParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Converts a wall-clock time in `timeZone` to a UTC timestamp. */
export function zonedToUtc(year, month0, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month0, day, hour, minute, 0);
  let ts = guess - tzOffsetMs(guess, timeZone);
  // Second pass handles DST transitions
  ts = guess - tzOffsetMs(ts, timeZone);
  return ts;
}

/** Returns today's calendar date in `timeZone` as { year, month0, day }. */
export function todayInZone(nowMs, timeZone) {
  const p = tzParts(nowMs, timeZone);
  return { year: p.year, month0: p.month - 1, day: p.day };
}

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ── Reminder computation (mirrors src/notifications.js rules) ───────────────

function resolveReminder(evt, settings) {
  const defaultRem = settings.defaultReminderMinutes !== undefined && settings.defaultReminderMinutes !== null
    ? parseInt(settings.defaultReminderMinutes, 10)
    : 15;
  return evt.reminder_minutes !== undefined && evt.reminder_minutes !== null
    ? parseInt(evt.reminder_minutes, 10)
    : defaultRem;
}

function triggersFor({ evt, startMs, settings, keyBase, timeZone }) {
  const remMin = resolveReminder(evt, settings);
  const notifyOnStart = settings.notifyOnStart !== false;
  const out = [];

  if (remMin > 0) {
    const tag = `${keyBase}_rem_${remMin}m`;
    out.push({
      at: startMs - remMin * 60000,
      kind: 'advance',
      key: tag,
      payload: buildPayload({
        title: evt.title, location: evt.location, startMs, minutes: remMin,
        kind: 'advance', tag, eventId: evt.id, timeZone,
      }),
    });
  }
  if ((notifyOnStart || remMin === 0) && remMin !== -1) {
    const tag = `${keyBase}_now`;
    out.push({
      at: startMs,
      kind: 'now',
      key: tag,
      payload: buildPayload({
        title: evt.title, location: evt.location, startMs, minutes: 0,
        kind: 'now', tag, eventId: evt.id, timeZone,
      }),
    });
  }
  return out;
}

/** Reminders the server will send in the next `horizonMs`, sorted by time. */
export function computeUpcomingReminders(data, nowMs, horizonMs) {
  return computeDueReminders(data, nowMs, { earlyMs: horizonMs, lateMs: 0 })
    .sort((a, b) => a.at - b.at);
}

/**
 * Returns every reminder (one-off + recurring) whose trigger time falls in
 * (nowMs - lateMs, nowMs + earlyMs].
 */
export function computeDueReminders(data, nowMs, { earlyMs, lateMs }) {
  const settings = data.settings || {};
  const timeZone = isValidTimeZone(data.timeZone) ? data.timeZone : 'UTC';
  const inWindow = (t) => t > nowMs - lateMs && t <= nowMs + earlyMs;
  const due = [];

  // Decides whether a trigger should be sent now, fixing up late ones.
  const accept = (t, evt, startMs) => {
    if (!inWindow(t.at)) return;
    // Event created after this reminder's time (e.g. "remind me 20 min before"
    // with only 12 min left): the user already knows, don't send it late.
    const createdMs = new Date(evt.created_at).getTime();
    if (Number.isFinite(createdMs) && createdMs > t.at + 60000) return;

    if (t.kind === 'advance' && t.at < nowMs - 60000) {
      // Sent late (missed tick): say how much time is really left
      const remaining = Math.round((startMs - nowMs) / 60000);
      if (remaining <= 0) return; // the "starting now" reminder covers it
      t = {
        ...t,
        payload: buildPayload({
          title: evt.title, location: evt.location, startMs, minutes: remaining,
          kind: 'advance', tag: t.key, eventId: evt.id, timeZone,
        }),
      };
    }
    due.push(t);
  };

  // One-off events
  for (const evt of data.events || []) {
    const startMs = new Date(evt.start_time).getTime();
    if (!Number.isFinite(startMs)) continue;
    for (const t of triggersFor({ evt, startMs, settings, keyBase: evt.id, timeZone })) {
      accept(t, evt, startMs);
    }
  }

  // Recurring events: look at occurrences from yesterday up to 8 days ahead
  // (covers reminders set up to a week in advance).
  const today = todayInZone(nowMs, timeZone);
  for (let offset = -1; offset <= 8; offset++) {
    const d = new Date(Date.UTC(today.year, today.month0, today.day + offset));
    const y = d.getUTCFullYear();
    const m0 = d.getUTCMonth();
    const day = d.getUTCDate();
    const weekday = d.getUTCDay();
    const daysInMonth = new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
    const dateKey = `${y}-${m0 + 1}-${day}`;

    for (const evt of data.recurring || []) {
      let matches;
      if (evt.recurrence_type === 'weekly_days') {
        const days = Array.isArray(evt.days_of_week) ? evt.days_of_week.map(Number) : [];
        matches = days.includes(weekday);
      } else {
        matches = Math.min(evt.day_of_month || 1, daysInMonth) === day;
      }
      if (!matches) continue;

      const startMs = zonedToUtc(y, m0, day, evt.start_hour || 0, evt.start_minute || 0, timeZone);
      const keyBase = `rec_${evt.id}_${dateKey}`;
      for (const t of triggersFor({ evt, startMs, settings, keyBase, timeZone })) {
        accept(t, evt, startMs);
      }
    }
  }

  return due;
}

// ── Daily summary & budget alerts ────────────────────────────────────────────

const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
  'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function formatMoney(amount, currency) {
  try {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency', currency: currency || 'MXN', maximumFractionDigits: 0,
    }).format(amount || 0);
  } catch {
    return `$${Math.round(amount || 0).toLocaleString('es-MX')}`;
  }
}

function parseHHMM(value, fallback = '08:00') {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || fallback)) || /^(\d{1,2}):(\d{2})$/.exec(fallback);
  return { hour: Math.min(23, parseInt(m[1], 10)), minute: Math.min(59, parseInt(m[2], 10)) };
}

/**
 * Returns { key, payload } when the daily summary is due (from the chosen time
 * up to 60 min later, so a missed cron tick still delivers it), else null.
 */
export function computeDailySummary(data, nowMs) {
  const settings = data.settings || {};
  if (settings.dailySummaryEnabled === false) return null;
  const timeZone = isValidTimeZone(data.timeZone) ? data.timeZone : 'UTC';
  const today = todayInZone(nowMs, timeZone);
  const { hour, minute } = parseHHMM(settings.dailySummaryTime);
  const at = zonedToUtc(today.year, today.month0, today.day, hour, minute, timeZone);
  if (nowMs < at || nowMs > at + 60 * 60 * 1000) return null;

  const dayStart = zonedToUtc(today.year, today.month0, today.day, 0, 0, timeZone);
  const dayEnd = zonedToUtc(today.year, today.month0, today.day + 1, 0, 0, timeZone);
  const items = [];

  for (const evt of data.events || []) {
    const startMs = new Date(evt.start_time).getTime();
    if (startMs >= nowMs - 30 * 60000 && startMs < dayEnd && startMs >= dayStart) {
      items.push({ startMs, title: evt.title });
    }
  }
  const weekday = new Date(Date.UTC(today.year, today.month0, today.day)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(today.year, today.month0 + 1, 0)).getUTCDate();
  for (const evt of data.recurring || []) {
    const matches = evt.recurrence_type === 'weekly_days'
      ? (evt.days_of_week || []).map(Number).includes(weekday)
      : Math.min(evt.day_of_month || 1, daysInMonth) === today.day;
    if (!matches) continue;
    const startMs = zonedToUtc(today.year, today.month0, today.day, evt.start_hour || 0, evt.start_minute || 0, timeZone);
    if (startMs >= nowMs - 30 * 60000) items.push({ startMs, title: evt.title });
  }
  items.sort((a, b) => a.startMs - b.startMs);

  const lines = [];
  if (items.length === 0) {
    lines.push('📅 No tienes eventos hoy.');
  } else {
    const shown = items.slice(0, 4).map(i => `${formatTime(i.startMs, timeZone)} ${i.title}`);
    const more = items.length > 4 ? ` y ${items.length - 4} más` : '';
    lines.push(`📅 Hoy (${items.length}): ${shown.join(' · ')}${more}`);
  }

  // Spending this month (the snapshot is from the last sync; a new month
  // without a sync yet means nothing spent so far).
  const fin = data.finance;
  const monthKey = `${today.year}-${String(today.month0 + 1).padStart(2, '0')}`;
  const sameMonth = fin && fin.month === monthKey;
  const expense = sameMonth ? fin.expense : 0;
  lines.push(`💰 Llevas ${formatMoney(expense, settings.currency)} gastados en ${MONTHS_ES[today.month0]}.`);
  if (sameMonth) {
    const tight = (fin.budgets || [])
      .filter(b => b.limit > 0 && b.spent / b.limit >= 0.8)
      .map(b => `${b.category} ${Math.round((b.spent / b.limit) * 100)}%`);
    if (tight.length) lines.push(`⚠️ Presupuesto: ${tight.slice(0, 3).join(' · ')}`);
  }

  const dateKey = `${today.year}-${today.month0 + 1}-${today.day}`;
  return {
    key: `daily_${dateKey}`,
    payload: {
      title: 'Jarvis — Tu resumen del día ☀️',
      body: lines.join('\n'),
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: `daily_${dateKey}`,
      data: { url: '/' },
    },
  };
}

/**
 * Sends a push the first time a category reaches 80% and 100% of its monthly
 * limit. Each level fires once per category per month.
 */
export async function checkBudgetAlerts(redis, userId, data) {
  const settings = data.settings || {};
  const fin = data.finance;
  if (settings.notificationsEnabled === false || settings.budgetAlertsEnabled === false) return [];
  if (!fin || !/^\d{4}-\d{2}$/.test(fin.month)) return [];

  const sent = [];
  for (const b of fin.budgets || []) {
    if (!(b.limit > 0)) continue;
    const ratio = b.spent / b.limit;
    const level = ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0;
    if (!level) continue;

    const catId = encodeURIComponent(b.category).slice(0, 80);
    const markKey = (lvl) => `push:budget:${userId}:${fin.month}:${catId}:${lvl}`;
    const fresh = await redis.set(markKey(level), 1, { nx: true, ex: 60 * 60 * 24 * 40 });
    if (!fresh) continue;
    // Reaching 100% straight away also covers the 80% warning
    if (level === 100) await redis.set(markKey(80), 1, { nx: true, ex: 60 * 60 * 24 * 40 });

    const money = (n) => formatMoney(n, settings.currency);
    const body = level === 100
      ? `Llegaste al límite de "${b.category}": llevas ${money(b.spent)} de ${money(b.limit)}${b.spent > b.limit ? ` (te pasaste ${money(b.spent - b.limit)})` : ''}.`
      : `Llevas ${Math.round(ratio * 100)}% de tu límite en "${b.category}": ${money(b.spent)} de ${money(b.limit)}. Te quedan ${money(b.limit - b.spent)}.`;

    try {
      const result = await sendPushToUser(redis, userId, `budget_${fin.month}_${catId}_${level}`, {
        title: level === 100 ? '⚠️ Presupuesto agotado' : '⚠️ Presupuesto casi agotado',
        body,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: `budget-${b.category}`,
        data: { url: '/' },
      }, 'presupuesto');
      sent.push({ category: b.category, level, result });
    } catch (err) {
      // Let a later sync retry it
      await redis.del(markKey(level));
      console.error(`[budget] Error sending alert for ${b.category}:`, err?.statusCode, err?.message);
    }
  }
  return sent;
}
