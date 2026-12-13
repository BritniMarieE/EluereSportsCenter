import { neon } from '@neondatabase/serverless';
import webpush from 'web-push';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  if (!process.env.DATABASE_URL || !process.env.VAPID_PUBLIC_KEY ||
      !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
    return res.status(503).json({ error: 'Push notification environment is incomplete.' });
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!body?.endpoint || typeof body.endpoint !== 'string') {
      return res.status(400).json({ error: 'Missing subscription endpoint.' });
    }
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`
      SELECT endpoint, subscription
      FROM sports_push_subscriptions
      WHERE endpoint = ${body.endpoint}
      LIMIT 1
    `;
    if (!rows.length) return res.status(404).json({ error: 'This device is not registered for sports alerts.' });

    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT,
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    await webpush.sendNotification(rows[0].subscription, JSON.stringify({
      title: 'ELUERE SPORTS CENTER TEST',
      body: 'Push notifications are working on this device.',
      tag: `test-${Date.now()}`,
      url: '/'
    }));
    return res.status(200).json({ ok: true, sent: 1 });
  } catch (error) {
    if ([404, 410].includes(error?.statusCode)) {
      try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const sql = neon(process.env.DATABASE_URL);
        await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${body.endpoint}`;
      } catch (cleanupError) {
        console.error('Expired test subscription cleanup failed:', cleanupError);
      }
      return res.status(410).json({ error: 'This device subscription expired. Turn alerts off and on again.' });
    }
    console.error('Push test failed:', error);
    return res.status(500).json({ error: 'Could not send a test notification.' });
  }
}
