import { neon } from '@neondatabase/serverless';

function database() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured.');
  return neon(process.env.DATABASE_URL);
}

async function ensureTables(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS sports_push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      subscription JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS sports_redzone_state (
      game_id TEXT PRIMARY KEY,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    if (!process.env.VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'Push notifications are not configured.' });
    return res.status(200).json({ publicKey: process.env.VAPID_PUBLIC_KEY });
  }
  if (req.method === 'DELETE') {
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!body?.endpoint) return res.status(400).json({ error: 'Missing subscription endpoint.' });
      const sql = database();
      await ensureTables(sql);
      await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${body.endpoint}`;
      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('Push unsubscribe error:', error);
      return res.status(500).json({ error: 'Could not remove push subscription.' });
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  try {
    const subscription = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Invalid push subscription.' });
    }
    const sql = database();
    await ensureTables(sql);
    await sql`
      INSERT INTO sports_push_subscriptions (endpoint, subscription)
      VALUES (${subscription.endpoint}, ${JSON.stringify(subscription)}::jsonb)
      ON CONFLICT (endpoint) DO UPDATE SET subscription = EXCLUDED.subscription
    `;
    return res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Push subscription error:', error);
    return res.status(500).json({ error: 'Could not save push subscription.' });
  }
}
