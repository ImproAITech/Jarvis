// api/push/test.js
// Sends a test push to a user right now, through the same path real
// reminders use. Used by the "Diagnóstico" button in Ajustes.

import { getRedis, parseBody, sendPushToUser } from '../_lib/push.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const { userId } = parseBody(req);
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Missing userId' });
    }

    // One test per user per 20 seconds (the dedupe lock doubles as rate limit)
    const bucket = Math.floor(Date.now() / 20000);
    const result = await sendPushToUser(getRedis(), userId, `test_${bucket}`, {
      title: 'Jarvis 🤖 — Prueba del servidor',
      body: '✅ Las notificaciones en segundo plano funcionan.',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: 'jarvis-server-test',
      data: { url: '/' },
    }, 'prueba');

    return res.status(200).json({ result });
  } catch (err) {
    console.error('[test] Error:', err?.statusCode, err?.body || err);
    return res.status(500).json({
      error: 'Failed to send',
      statusCode: err?.statusCode,
      details: String(err?.body || err?.message || err).slice(0, 300),
    });
  }
}
