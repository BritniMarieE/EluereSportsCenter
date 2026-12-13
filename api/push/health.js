import { neon } from '@neondatabase/serverless';
import webpush from 'web-push';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const checks = {
    databaseConfigured: Boolean(process.env.DATABASE_URL),
    vapidPublicConfigured: Boolean(process.env.VAPID_PUBLIC_KEY),
    vapidPrivateConfigured: Boolean(process.env.VAPID_PRIVATE_KEY),
    vapidSubjectConfigured: Boolean(process.env.VAPID_SUBJECT),
    databaseConnected: false,
    vapidValid: false
  };
  try {
    if (checks.databaseConfigured) {
      const sql = neon(process.env.DATABASE_URL);
      await sql`SELECT 1 AS ok`;
      checks.databaseConnected = true;
    }
    if (checks.vapidPublicConfigured && checks.vapidPrivateConfigured && checks.vapidSubjectConfigured) {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      checks.vapidValid = true;
    }
    const ok = checks.databaseConnected && checks.vapidValid;
    return res.status(ok ? 200 : 503).json({ ok, checks });
  } catch (error) {
    console.error('Push health check failed:', error);
    return res.status(503).json({ ok: false, checks });
  }
}
