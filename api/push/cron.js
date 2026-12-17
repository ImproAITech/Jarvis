// api/push/cron.js
// Called by a QStash schedule (every 5 minutes by default, see PUSH_CRON).
// Walks every user's synced events/recurring events and sends any reminder
// that is due now. Reminders already sent (by this cron or by a precise QStash
// message from schedule.js) are skipped thanks to a Redis dedupe lock.
//
// Manual use:
//   GET /api/push/cron            → run once and return a summary
//   GET /api/push/cron?setup=1    → (re)create the QStash schedule

import {
  getRedis, keys, computeDueReminders, sendPushToUser, ensureCronSchedule,
  computeDailySummary,
} from '../_lib/push.js';

// The cron runs every 5 min, so accept reminders up to 2.5 min early.
// Accept late ones for 10 min in case a tick was missed (the text then
// reflects the real time left).
const EARLY_MS = 150 * 1000;
const LATE_MS = 10 * 60 * 1000;

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const redis = getRedis();

  if (req.query?.setup) {
    try {
      const result = await ensureCronSchedule(req, redis, { force: true });
      return res.status(result.ok ? 200 : 500).json(result);
    } catch (err) {
      console.error('[cron] setup error:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  const now = Date.now();
  const summary = { users: 0, due: 0, sent: 0, duplicate: 0, noSubscription: 0, expired: 0, errors: 0 };

  try {
    const userIds = (await redis.smembers(keys.users)) || [];
    summary.users = userIds.length;

    for (const userId of userIds) {
      const raw = await redis.get(keys.data(userId));
      if (!raw) {
        // Data expired (user hasn't opened the app in 90 days)
        await redis.srem(keys.users, userId);
        continue;
      }
      const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (data.settings?.notificationsEnabled === false) continue;

      const due = computeDueReminders(data, now, { earlyMs: EARLY_MS, lateMs: LATE_MS });
      try {
        const daily = computeDailySummary(data, now);
        if (daily) due.push({ ...daily, source: 'resumen' });
      } catch (err) {
        console.error(`[cron] Daily summary failed for ${userId}:`, err?.message);
      }
      summary.due += due.length;

      for (const reminder of due) {
        try {
          const result = await sendPushToUser(redis, userId, reminder.key, reminder.payload, reminder.source || 'cron');
          if (result === 'sent') summary.sent++;
          else if (result === 'duplicate') summary.duplicate++;
          else if (result === 'no-subscription') summary.noSubscription++;
          else if (result === 'expired') { summary.expired++; break; }
        } catch (err) {
          summary.errors++;
          console.error(`[cron] Error sending ${reminder.key} to ${userId}:`, err?.statusCode, err?.body || err?.message);
        }
      }
    }

    if (summary.due > 0) console.log('[cron]', JSON.stringify(summary));
    return res.status(200).json({ success: true, ...summary });
  } catch (err) {
    console.error('[cron] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
