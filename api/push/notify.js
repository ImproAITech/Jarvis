// api/push/notify.js
// Called by QStash at the exact moment a one-off reminder should fire
// (scheduled by schedule.js). The cron in cron.js covers the same reminders
// as a fallback; a shared Redis lock makes sure only one of them sends it.

import { Receiver } from '@upstash/qstash';
import {
  getRedis, parseBody, keys, buildPayload, sendPushToUser,
} from '../_lib/push.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    console.error('[notify] VAPID keys not configured');
    return res.status(500).json({ error: 'VAPID keys not configured' });
  }

  // Verify QStash signature if keys are provided (warning only, see ca57327)
  if (process.env.QSTASH_CURRENT_SIGNING_KEY) {
    try {
      const signature = req.headers['upstash-signature'];
      if (signature) {
        const receiver = new Receiver({
          currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
          nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY || process.env.QSTASH_CURRENT_SIGNING_KEY,
        });
        const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        await receiver.verify({ signature, body: rawBody });
      }
    } catch (sigErr) {
      console.warn('[notify] QStash signature verification warning (continuing):', sigErr.message);
    }
  }

  const redis = getRedis();

  try {
    const { userId, event, reminderMinutes } = parseBody(req);
    if (!userId || !event || !event.id) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // If the client has synced its events, make sure this event still exists
    // and wasn't moved — otherwise this message is stale.
    const dataRaw = await redis.get(keys.data(userId));
    let timeZone;
    if (dataRaw) {
      const data = typeof dataRaw === 'string' ? JSON.parse(dataRaw) : dataRaw;
      timeZone = data.timeZone;
      const current = (data.events || []).find(e => e.id === event.id);
      if (!current || new Date(current.start_time).getTime() !== new Date(event.start).getTime()) {
        return res.status(200).json({ skipped: true, reason: 'Event deleted or rescheduled' });
      }
    }

    const minutes = parseInt(reminderMinutes, 10) || 0;
    const kind = minutes > 0 ? 'advance' : 'now';
    // Same keys the cron and the in-app monitor use
    const key = kind === 'now' ? `${event.id}_now` : `${event.id}_rem_${minutes}m`;
    const payload = buildPayload({
      title: event.title,
      location: event.location,
      startMs: new Date(event.start).getTime(),
      minutes,
      kind,
      tag: key,
      eventId: event.id,
      timeZone,
    });

    const result = await sendPushToUser(redis, userId, key, payload, 'exacto');
    if (result === 'no-subscription') {
      console.warn(`[notify] No subscription found for userId: ${userId}`);
    }
    // Always 200 so QStash doesn't burn retries on permanent conditions
    return res.status(200).json({ result });
  } catch (err) {
    console.error('[notify] Error sending push:', err?.statusCode, err?.body || err);
    // 500 → QStash retries; the cron is also a fallback
    return res.status(500).json({ error: 'Failed to send notification' });
  }
}
