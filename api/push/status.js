// api/push/status.js
// Returns what the server knows about a user's reminders: the next ones it
// will send and the last send attempts. Shown in the app's diagnostics.

import {
  getRedis, parseBody, keys, computeUpcomingReminders,
} from '../_lib/push.js';

const HORIZON_MS = 48 * 60 * 60 * 1000;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const { userId } = parseBody(req);
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Missing userId' });
    }

    const redis = getRedis();
    const [sub, dataRaw, logRaw] = await Promise.all([
      redis.get(keys.sub(userId)),
      redis.get(keys.data(userId)),
      redis.lrange(keys.log(userId), 0, 14),
    ]);

    const data = dataRaw ? (typeof dataRaw === 'string' ? JSON.parse(dataRaw) : dataRaw) : null;
    const upcoming = data
      ? computeUpcomingReminders(data, Date.now(), HORIZON_MS).slice(0, 15).map(r => ({
        at: r.at,
        kind: r.kind,
        body: r.payload.body,
      }))
      : [];

    const log = (logRaw || []).map(e => (typeof e === 'string' ? JSON.parse(e) : e));

    return res.status(200).json({
      hasSubscription: !!sub,
      syncedAt: data?.updatedAt || null,
      timeZone: data?.timeZone || null,
      defaultReminderMinutes: data?.settings?.defaultReminderMinutes ?? null,
      upcoming,
      log,
    });
  } catch (err) {
    console.error('[status] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
