// api/push/schedule.js
// Schedules a precise push reminder for a one-off event via a delayed QStash
// message. This is the "exact time" path; cron.js is the fallback that also
// covers recurring events and reminders too far ahead for a delayed message.

import { getRedis, withQStash, parseBody, getBaseUrl } from '../_lib/push.js';

// QStash caps how far ahead a message can be delayed (7 days on the free plan).
// Anything beyond this is left to the cron.
const MAX_DELAY_SECONDS = 6 * 24 * 60 * 60;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const { userId, event, reminderMinutes } = parseBody(req);

    if (!userId || !event || !event.id || !event.start || reminderMinutes == null) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const eventStart = new Date(event.start);
    const notifyAt = new Date(eventStart.getTime() - reminderMinutes * 60 * 1000);
    const nowMs = Date.now();

    if (notifyAt.getTime() <= nowMs) {
      return res.status(200).json({ skipped: true, reason: 'Notification time already passed' });
    }

    const delaySeconds = Math.floor((notifyAt.getTime() - nowMs) / 1000);
    if (delaySeconds > MAX_DELAY_SECONDS) {
      return res.status(200).json({ skipped: true, reason: 'Too far ahead; handled by cron', scheduledFor: notifyAt.toISOString() });
    }

    const notifyUrl = `${getBaseUrl(req)}/api/push/notify`;
    const messageId = `${userId}_${event.id}_${reminderMinutes}_${eventStart.getTime()}`.replace(/[^\w-]/g, '_');

    console.log(`[schedule] Scheduling QStash push to ${notifyUrl} in ${delaySeconds}s for event ${event.id}`);

    await withQStash(getRedis(), (qstash) => qstash.publishJSON({
      url: notifyUrl,
      body: { userId, event, reminderMinutes },
      delay: delaySeconds,
      deduplicationId: messageId,
    }));

    return res.status(200).json({ success: true, scheduledFor: notifyAt.toISOString() });
  } catch (err) {
    console.error('[schedule] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error', details: err.message });
  }
}
