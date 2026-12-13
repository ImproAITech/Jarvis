// api/push/subscribe.js
// Stores a user's Web Push subscription in Upstash Redis.
// If the client sends a subscription the push service already rejected
// (410/404), responds { stale: true } so the client creates a fresh one.

import { getRedis, parseBody, keys, SUB_TTL } from '../_lib/push.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const redis = getRedis();

  try {
    const { userId, subscription } = parseBody(req);

    if (!userId || !subscription || !subscription.endpoint) {
      return res.status(400).json({ error: 'Missing userId or subscription' });
    }

    const deadEndpoint = await redis.get(keys.dead(userId));
    if (deadEndpoint && deadEndpoint === subscription.endpoint) {
      return res.status(200).json({ success: false, stale: true });
    }

    // TTL: 90 days, refreshed every time the app is opened
    await redis.set(keys.sub(userId), JSON.stringify(subscription), { ex: SUB_TTL });
    await redis.sadd(keys.users, userId);
    if (deadEndpoint) await redis.del(keys.dead(userId));

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('[subscribe] Error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
