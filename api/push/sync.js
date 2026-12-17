// api/push/sync.js
// The client uploads its events, recurring events and reminder settings here so
// the server can send reminders even when the app is closed (see cron.js).
// Also makes sure the QStash cron schedule that drives cron.js exists.

import {
  getRedis, parseBody, keys, SUB_TTL, isValidTimeZone, ensureCronSchedule,
  checkBudgetAlerts,
} from '../_lib/push.js';

const MAX_EVENTS = 300;
const MAX_RECURRING = 100;
const MAX_BUDGETS = 50;

function pickFinance(f) {
  if (!f || typeof f !== 'object' || !/^\d{4}-\d{2}$/.test(String(f.month))) return null;
  return {
    month: String(f.month),
    expense: Number(f.expense) || 0,
    budgets: (Array.isArray(f.budgets) ? f.budgets : []).slice(0, MAX_BUDGETS).map(b => ({
      category: String(b.category || '').slice(0, 80),
      limit: Number(b.limit) || 0,
      spent: Number(b.spent) || 0,
    })).filter(b => b.category && b.limit > 0),
  };
}

function pickTime(value) {
  return /^\d{1,2}:\d{2}$/.test(String(value)) ? String(value) : '08:00';
}

function pickEvent(e) {
  return {
    id: String(e.id),
    title: String(e.title || 'Evento').slice(0, 200),
    start_time: e.start_time,
    location: String(e.location || '').slice(0, 200),
    reminder_minutes: e.reminder_minutes ?? null,
    created_at: e.created_at || null,
  };
}

function pickRecurring(e) {
  return {
    id: String(e.id),
    title: String(e.title || 'Evento').slice(0, 200),
    location: String(e.location || '').slice(0, 200),
    recurrence_type: e.recurrence_type === 'weekly_days' ? 'weekly_days' : 'monthly_day',
    day_of_month: parseInt(e.day_of_month, 10) || 1,
    days_of_week: Array.isArray(e.days_of_week) ? e.days_of_week.map(Number) : [],
    start_hour: parseInt(e.start_hour, 10) || 0,
    start_minute: parseInt(e.start_minute, 10) || 0,
    reminder_minutes: e.reminder_minutes ?? null,
    created_at: e.created_at || null,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const redis = getRedis();

  try {
    const { userId, timeZone, settings = {}, events = [], recurring = [], finance } = parseBody(req);
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Missing userId' });
    }

    // Only keep one-off events that can still produce a reminder
    const cutoff = Date.now() - 60 * 60 * 1000;
    const upcoming = (Array.isArray(events) ? events : [])
      .filter(e => e && e.id && new Date(e.start_time).getTime() > cutoff)
      .slice(0, MAX_EVENTS)
      .map(pickEvent);

    const data = {
      timeZone: isValidTimeZone(timeZone) ? timeZone : 'UTC',
      settings: {
        defaultReminderMinutes: settings.defaultReminderMinutes ?? 15,
        notifyOnStart: settings.notifyOnStart !== false,
        notificationsEnabled: settings.notificationsEnabled !== false,
        dailySummaryEnabled: settings.dailySummaryEnabled !== false,
        dailySummaryTime: pickTime(settings.dailySummaryTime),
        budgetAlertsEnabled: settings.budgetAlertsEnabled !== false,
        currency: /^[A-Z]{3}$/.test(String(settings.currency)) ? settings.currency : 'MXN',
      },
      finance: pickFinance(finance),
      events: upcoming,
      recurring: (Array.isArray(recurring) ? recurring : []).slice(0, MAX_RECURRING).map(pickRecurring),
      updatedAt: new Date().toISOString(),
    };

    await redis.set(keys.data(userId), JSON.stringify(data), { ex: SUB_TTL });
    await redis.sadd(keys.users, userId);

    let budgetAlerts = [];
    try {
      budgetAlerts = await checkBudgetAlerts(redis, userId, data);
    } catch (budgetErr) {
      console.error('[sync] Budget alert check failed:', budgetErr);
    }

    let cron;
    try {
      cron = await ensureCronSchedule(req, redis);
    } catch (cronErr) {
      console.error('[sync] Could not create QStash cron schedule:', cronErr);
      cron = { ok: false, reason: cronErr.message };
    }

    return res.status(200).json({
      success: true,
      events: data.events.length,
      recurring: data.recurring.length,
      budgetAlerts,
      cron,
    });
  } catch (err) {
    console.error('[sync] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
