import { neon } from '@neondatabase/serverless';
import webpush from 'web-push';

const PRIORITY_TEAMS = new Set(['Seattle Seahawks', 'Houston Texans']);

function todayPacific() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return value.year + value.month + value.day;
}

function isInsideRedZone(situation, offense) {
  if (!situation || !offense) return false;
  if (situation.isRedZone === true) return true;
  const spot = String(situation.possessionText || situation.yardLineText || '');
  const match = /^([A-Z]{2,4})\s+(\d+)$/.exec(spot);
  if (match && match[1] !== offense.abbreviation && Number(match[2]) <= 20) return true;
  const yardLine = Number(situation.yardLine);
  return Number.isFinite(yardLine) && yardLine > 0 && yardLine <= 20;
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
  await sql`
    CREATE TABLE IF NOT EXISTS sports_pregame_alerts (
      game_id TEXT PRIMARY KEY,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS nfl_score_state (
      game_id TEXT PRIMARY KEY,
      score_snapshot TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS sports_final_alerts (
      game_id TEXT PRIMARY KEY,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  if (!process.env.DATABASE_URL || !process.env.VAPID_PUBLIC_KEY ||
      !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) {
    return res.status(503).json({ error: 'Push notification environment is incomplete.' });
  }

  try {
    const sql = neon(process.env.DATABASE_URL);
    await ensureTables(sql);
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT,
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );

    // Manual test: POST /api/cron/redzone?test=1 sends one sample notification to every
    // subscribed device. It still requires the bearer secret and writes no game state.
    const testMode = new URL(req.url || '/', 'http://localhost').searchParams.get('test') === '1';
    if (testMode) {
      const subscriptions = await sql`SELECT endpoint, subscription FROM sports_push_subscriptions`;
      const payload = JSON.stringify({
        title: 'ELUERE SPORTS CENTER TEST',
        body: 'Push notifications are working on this device.',
        tag: `test-${Date.now()}`,
        url: '/'
      });
      const results = await Promise.allSettled(subscriptions.map((row) =>
        webpush.sendNotification(row.subscription, payload)
      ));
      let sent = 0;
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        if (result.status === 'fulfilled') sent += 1;
        else if ([404, 410].includes(result.reason?.statusCode)) {
          await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
        } else {
          console.error('Test push failed:', result.reason?.message || result.reason);
        }
      }
      return res.status(200).json({ ok: true, test: true, subscribedDevices: subscriptions.length, sent });
    }

    const date = todayPacific();
    const response = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${date}`,
      { headers: { 'User-Agent': 'EluereSportsCenter/1.0' }, cache: 'no-store' }
    );
    if (!response.ok) throw new Error(`ESPN scoreboard returned HTTP ${response.status}`);
    const scoreboard = await response.json();
    const events = scoreboard.events || [];
    const subscriptions = await sql`SELECT endpoint, subscription FROM sports_push_subscriptions`;
    const existing = await sql`SELECT game_id, active FROM sports_redzone_state`;
    const stateByGame = new Map(existing.map((row) => [String(row.game_id), row.active]));
    const pregameRows = await sql`SELECT game_id FROM sports_pregame_alerts`;
    const pregameSent = new Set(pregameRows.map((row) => String(row.game_id)));
    const scoreRows = await sql`SELECT game_id, score_snapshot FROM nfl_score_state`;
    const scoreByGame = new Map(scoreRows.map((row) => [String(row.game_id), String(row.score_snapshot)]));
    const finalRows = await sql`SELECT game_id FROM sports_final_alerts`;
    const finalSent = new Set(finalRows.map((row) => String(row.game_id)));

    const activeIds = new Set();
    let alertsSent = 0;

    for (const event of events) {
      const competition = event.competitions?.[0];
      const status = competition?.status?.type || event.status?.type || {};
      const teams = (competition?.competitors || []).map((competitor) => ({
        id: String(competitor.id || competitor.team?.id || ''),
        name: competitor.team?.displayName || competitor.team?.name || 'Unknown',
        abbreviation: competitor.team?.abbreviation || '',
        score: competitor.score ?? '—'
      }));
      const situation = competition?.situation;
      const isFavoriteNflGame = teams.some((team) => PRIORITY_TEAMS.has(team.name));
      const scoreSnapshot = teams.map((team) => `${team.id}:${team.score}`).sort().join('|');
      const scoreState = scoreByGame.get(String(event.id));

      // For the Seahawks and Texans, notify only when the scoreboard changes.
      // The first in-progress observation seeds the baseline without a noisy alert.
      if (isFavoriteNflGame && status.state === 'in' && scoreState !== undefined &&
          scoreState !== scoreSnapshot) {
        const matchup = teams.map((team) => `${team.abbreviation} ${team.score}`).join(' · ');
        const favorite = teams.find((team) => PRIORITY_TEAMS.has(team.name));
        const period = competition?.status?.type?.shortDetail || competition?.status?.type?.detail || 'Game in progress';
        const payload = JSON.stringify({
          title: `${favorite.name.toUpperCase()} SCORE UPDATE`,
          body: `${matchup} · ${period}`,
          tag: `nfl-score-${event.id}-${Date.now()}`,
          url: '/'
        });
        const results = await Promise.allSettled(subscriptions.map((row) =>
          webpush.sendNotification(row.subscription, payload)
        ));
        let delivered = false;
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (result.status === 'fulfilled') {
            alertsSent += 1;
            delivered = true;
          } else if ([404, 410].includes(result.reason?.statusCode)) {
            await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
          } else {
            console.error('NFL score update push failed:', result.reason?.message || result.reason);
          }
        }
        if (delivered) {
          await sql`
            INSERT INTO nfl_score_state (game_id, score_snapshot)
            VALUES (${String(event.id)}, ${scoreSnapshot})
            ON CONFLICT (game_id) DO UPDATE
            SET score_snapshot = EXCLUDED.score_snapshot, updated_at = NOW()
          `;
          scoreByGame.set(String(event.id), scoreSnapshot);
        }
      } else if (isFavoriteNflGame && status.state === 'in' && scoreState === undefined) {
        await sql`
          INSERT INTO nfl_score_state (game_id, score_snapshot)
          VALUES (${String(event.id)}, ${scoreSnapshot})
          ON CONFLICT (game_id) DO NOTHING
        `;
        scoreByGame.set(String(event.id), scoreSnapshot);
      }

      // One final-score notification for each Seahawks or Texans game.
      const nflIsFinal = isFavoriteNflGame && status.state === 'post' &&
        (status.completed === true || event.status?.type?.completed === true);
      if (nflIsFinal && !finalSent.has(`nfl:${event.id}`)) {
        const scoreLine = teams.map((team) => `${team.name} ${team.score}`).join(' · ');
        const favorite = teams.find((team) => PRIORITY_TEAMS.has(team.name));
        const winner = teams.find((team) => competition?.competitors?.find((item) =>
          String(item.id || item.team?.id || '') === team.id)?.winner === true);
        const payload = JSON.stringify({
          title: `${favorite.name.toUpperCase()} FINAL`,
          body: `${scoreLine}${winner ? ` · ${winner.name} win` : ''}`,
          tag: `final-nfl-${event.id}`,
          url: '/'
        });
        const results = await Promise.allSettled(subscriptions.map((row) =>
          webpush.sendNotification(row.subscription, payload)
        ));
        let delivered = false;
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (result.status === 'fulfilled') {
            alertsSent += 1;
            delivered = true;
          } else if ([404, 410].includes(result.reason?.statusCode)) {
            await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
          } else {
            console.error('NFL final-score push failed:', result.reason?.message || result.reason);
          }
        }
        if (delivered) {
          await sql`
            INSERT INTO sports_final_alerts (game_id) VALUES (${`nfl:${event.id}`})
            ON CONFLICT (game_id) DO NOTHING
          `;
          finalSent.add(`nfl:${event.id}`);
        }
      }

      const kickoff = Date.parse(event.date || competition?.date || '');
      const minutesToKickoff = (kickoff - Date.now()) / 60000;
      const priorityTeams = teams.filter((team) => PRIORITY_TEAMS.has(team.name));
      if (status.state === 'pre' && priorityTeams.length && Number.isFinite(kickoff) &&
          minutesToKickoff > 0 && minutesToKickoff <= 65 && minutesToKickoff > 55 &&
          !pregameSent.has(String(event.id))) {
        const kickoffLabel = new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
        }).format(new Date(kickoff));
        const matchup = teams.map((team) => team.name).join(' vs ');
        const payload = JSON.stringify({
          title: priorityTeams.length === 1
            ? `${priorityTeams[0].name.toUpperCase()} KICKOFF IN 1 HOUR`
            : 'YOUR TEAMS KICK OFF IN 1 HOUR',
          body: `${matchup} · Kickoff at ${kickoffLabel}`,
          tag: `pregame-${event.id}`,
          url: '/'
        });
        const results = await Promise.allSettled(subscriptions.map((row) =>
          webpush.sendNotification(row.subscription, payload)
        ));
        let pregameDelivered = false;
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (result.status === 'fulfilled') {
            alertsSent += 1;
            pregameDelivered = true;
          } else if ([404, 410].includes(result.reason?.statusCode)) {
            await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
          } else {
            console.error('Pregame push delivery failed:', result.reason?.message || result.reason);
          }
        }
        // Do not consume the one-time alert until at least one subscribed device receives it.
        if (pregameDelivered) {
          await sql`
            INSERT INTO sports_pregame_alerts (game_id) VALUES (${String(event.id)})
            ON CONFLICT (game_id) DO NOTHING
          `;
          pregameSent.add(String(event.id));
        }
      }
      const possessionId = String(situation?.possession?.id || situation?.possession || '');
      const offense = teams.find((team) => team.id === possessionId);
      const inside = status.state === 'in' && isInsideRedZone(situation, offense);
      const gameId = String(event.id);
      activeIds.add(gameId);

      if (inside && stateByGame.get(gameId) !== true) {
        const opponent = teams.find((team) => team.id !== possessionId);
        const priority = teams.some((team) => PRIORITY_TEAMS.has(team.name));
        const title = priority
          ? `${teams.find((team) => PRIORITY_TEAMS.has(team.name))?.name.toUpperCase()} RED ZONE`
          : 'NFL RED ZONE ALERT';
        const score = teams.map((team) => `${team.abbreviation} ${team.score}`).join(' · ');
        const body = `${offense.abbreviation} has the ball inside the 20 vs ${opponent?.abbreviation || 'opponent'}. ${score}`;
        const payload = JSON.stringify({
          title,
          body,
          tag: `redzone-${gameId}`,
          url: '/'
        });

        const results = await Promise.allSettled(subscriptions.map((row) =>
          webpush.sendNotification(row.subscription, payload)
        ));
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (result.status === 'fulfilled') alertsSent += 1;
          else if ([404, 410].includes(result.reason?.statusCode)) {
            await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
          } else {
            console.error('Push delivery failed:', result.reason?.message || result.reason);
          }
        }
      }

      await sql`
        INSERT INTO sports_redzone_state (game_id, active, updated_at)
        VALUES (${gameId}, ${inside}, NOW())
        ON CONFLICT (game_id) DO UPDATE
        SET active = EXCLUDED.active, updated_at = NOW()
      `;
    }


    // College football and NBA: favorite-team pregame reminders and final scores only.
    const scheduledSports = [
      {
        key: 'cfb',
        label: 'TEXAS LONGHORNS',
        url: `https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=${date}&groups=80&limit=300`,
        favorites: new Set(['Texas Longhorns']),
        pregameWord: 'KICKOFF'
      },
      {
        key: 'nba',
        label: 'NBA',
        url: `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${date}`,
        favorites: new Set(['San Antonio Spurs', 'Portland Trail Blazers']),
        pregameWord: 'TIP-OFF'
      }
    ];

    for (const sport of scheduledSports) {
      // One sport's ESPN outage must not block the others.
      let sportScoreboard;
      try {
        const sportResponse = await fetch(sport.url, {
          headers: { 'User-Agent': 'EluereSportsCenter/1.0' },
          cache: 'no-store'
        });
        if (!sportResponse.ok) {
          throw new Error(`${sport.key} scoreboard returned HTTP ${sportResponse.status}`);
        }
        sportScoreboard = await sportResponse.json();
      } catch (sportError) {
        console.error(`${sport.key} scoreboard check failed:`, sportError.message || sportError);
        continue;
      }
      for (const event of sportScoreboard.events || []) {
        const competition = event.competitions?.[0];
        const status = competition?.status?.type || event.status?.type || {};
        const teams = (competition?.competitors || []).map((competitor) => ({
          name: competitor.team?.displayName || competitor.team?.name || 'Unknown',
          abbreviation: competitor.team?.abbreviation || '',
          score: competitor.score ?? '—',
          winner: competitor.winner === true
        }));
        const favoriteTeams = teams.filter((team) => sport.favorites.has(team.name));
        if (!favoriteTeams.length) continue;

        const gameKey = `${sport.key}:${event.id}`;
        const kickoff = Date.parse(event.date || competition?.date || '');
        const minutesToStart = (kickoff - Date.now()) / 60000;

        if (status.state === 'pre' && Number.isFinite(kickoff) &&
            minutesToStart > 55 && minutesToStart <= 65 &&
            !pregameSent.has(gameKey)) {
          const startLabel = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            timeZoneName: 'short'
          }).format(new Date(kickoff));
          const matchup = teams.map((team) => team.name).join(' vs ');
          const title = favoriteTeams.length === 1
            ? `${favoriteTeams[0].name.toUpperCase()} ${sport.pregameWord} IN 1 HOUR`
            : `YOUR TEAMS ${sport.pregameWord} IN 1 HOUR`;
          const payload = JSON.stringify({
            title,
            body: `${matchup} · ${sport.pregameWord === 'KICKOFF' ? 'Kickoff' : 'Tip-off'} at ${startLabel}`,
            tag: `pregame-${gameKey}`,
            url: '/'
          });
          const results = await Promise.allSettled(subscriptions.map((row) =>
            webpush.sendNotification(row.subscription, payload)
          ));
          let delivered = false;
          for (let index = 0; index < results.length; index += 1) {
            const result = results[index];
            if (result.status === 'fulfilled') {
              alertsSent += 1;
              delivered = true;
            } else if ([404, 410].includes(result.reason?.statusCode)) {
              await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
            } else {
              console.error('Scheduled pregame push failed:', result.reason?.message || result.reason);
            }
          }
          if (delivered) {
            await sql`
              INSERT INTO sports_pregame_alerts (game_id) VALUES (${gameKey})
              ON CONFLICT (game_id) DO NOTHING
            `;
            pregameSent.add(gameKey);
          }
        }

        const isFinal = status.state === 'post' &&
          (status.completed === true || event.status?.type?.completed === true);
        if (isFinal && !finalSent.has(gameKey)) {
          const scoreLine = teams.map((team) => `${team.name} ${team.score}`).join(' · ');
          const winner = teams.find((team) => team.winner);
          const title = favoriteTeams.length === 1
            ? `${favoriteTeams[0].name.toUpperCase()} FINAL`
            : `YOUR TEAMS FINAL`;
          const payload = JSON.stringify({
            title,
            body: `${scoreLine}${winner ? ` · ${winner.name} win` : ''}`,
            tag: `final-${gameKey}`,
            url: '/'
          });
          const results = await Promise.allSettled(subscriptions.map((row) =>
            webpush.sendNotification(row.subscription, payload)
          ));
          let delivered = false;
          for (let index = 0; index < results.length; index += 1) {
            const result = results[index];
            if (result.status === 'fulfilled') {
              alertsSent += 1;
              delivered = true;
            } else if ([404, 410].includes(result.reason?.statusCode)) {
              await sql`DELETE FROM sports_push_subscriptions WHERE endpoint = ${subscriptions[index].endpoint}`;
            } else {
              console.error('Scheduled final-score push failed:', result.reason?.message || result.reason);
            }
          }
          if (delivered) {
            await sql`
              INSERT INTO sports_final_alerts (game_id) VALUES (${gameKey})
              ON CONFLICT (game_id) DO NOTHING
            `;
            finalSent.add(gameKey);
          }
        }
      }
    }

    // Reset stale game states so a later drive in the same game can alert again.
    for (const row of existing) {
      if (!activeIds.has(String(row.game_id))) {
        await sql`
          UPDATE sports_redzone_state SET active = FALSE, updated_at = NOW()
          WHERE game_id = ${String(row.game_id)}
        `;
      }
    }

    return res.status(200).json({ ok: true, gamesChecked: events.length, alertsSent, pregameGamesTracked: pregameSent.size });
  } catch (error) {
    console.error('RedZone scan failed:', error);
    return res.status(500).json({ error: 'RedZone scan failed.' });
  }
}
