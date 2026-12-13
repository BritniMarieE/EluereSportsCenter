# Eluere Sports Center — Sports Push Alerts

## What this adds

- RedZone detection across **all NFL games**.
- Seahawks and Texans alerts are labeled as priority notifications.
- One-hour pregame push notifications for Seahawks, Texans, Texas Longhorns, Spurs and Trail Blazers games, sent once per game.
- Seahawks and Texans: live score-change alerts and a final-score alert (the first in-game check only records a baseline).
- Texas Longhorns, Spurs and Trail Blazers: final-score alert only. No live score alerts.
- RedZone status appears in today's game cards, the individual team game buttons, and the My Teams tiles.
- iPhone push notifications are sent on a new RedZone entry, not on every five-minute scan.
- Notifications can arrive while the Sports Center is closed, once the app and server-side settings are configured.

## Required Vercel environment variables

Create a Neon Postgres database (or use an existing database) and add these variables to the Vercel project:

- `DATABASE_URL`: Neon pooled connection string.
- `VAPID_PUBLIC_KEY`: generated public VAPID key.
- `VAPID_PRIVATE_KEY`: generated private VAPID key. Keep this secret.
- `VAPID_SUBJECT`: a contact URI such as `mailto:you@example.com`.
- `CRON_SECRET`: a long random secret shared with the GitHub Actions workflow.

The API creates its database tables automatically on first use, including the pregame, final-score and NFL score-state ledgers.

### Generate VAPID keys

Run:

```sh
npm install
npm run generate-vapid-keys
```

Copy the printed values into Vercel environment variables. Do not commit the private key.

## Required GitHub Actions secrets

In the repository's Settings → Secrets and variables → Actions, add:

- `SPORTS_CENTER_URL`: the deployed site origin, for example `https://your-project.vercel.app` (no trailing slash).
- `CRON_SECRET`: exactly the same value configured in Vercel.

The workflow `.github/workflows/redzone-push.yml` checks the NFL, college football and NBA scoreboards every five minutes and calls the protected Vercel endpoint. It sends a pregame notification when a favorite team's start is 55–65 minutes away, then records that game so it is not sent twice. RedZone alerts are also sent on a new entry into the RedZone. GitHub Actions must be enabled for the repository, and scheduled workflows only run once this workflow file is on the default branch (`main`). Scheduled workflow execution can be delayed by GitHub.

## Enable on iPhone

1. Deploy the branch to the Sports Center's Vercel project after adding the environment variables.
2. Open the deployed site in Safari.
3. Use Share → Add to Home Screen.
4. Open Eluere Sports Center from its new Home Screen icon.
5. Tap **ENABLE SPORTS ALERTS** and allow notifications.

iOS Home Screen web push requires a supported iOS version and the installed web app to be opened from its Home Screen icon. Safari permission must be allowed.

## Test

- Send a sample notification to every subscribed device: `curl -X POST -H "Authorization: Bearer $CRON_SECRET" "https://YOUR-SITE/api/cron/redzone?test=1"`. The response shows `subscribedDevices` and `sent`. Test mode records no game state, so it never uses up a real alert.
- Use the workflow's Run workflow button to manually test the scanner.
- The endpoint is `POST /api/cron/redzone`; it requires the `CRON_SECRET` bearer token.
- Subscribe an iPhone from the installed Home Screen app first.
- After subscribing, the dashboard shows a **TEST ALERT** button. Tap it to send a test only to that device; it does not touch game-alert history.
- Check `GET /api/push/health` to confirm the database connection and VAPID configuration. It reports configuration status only and never returns secrets.
- A real NFL RedZone entry is required for an end-to-end RedZone delivery test.
- A Seahawks or Texans game within the one-hour pregame window is required for an end-to-end kickoff alert test.

## Security notes

- Never commit `DATABASE_URL`, `VAPID_PRIVATE_KEY`, or `CRON_SECRET`.
- The cron endpoint rejects requests without the bearer secret.
- Expired push subscriptions are removed automatically after a 404/410 delivery response.
