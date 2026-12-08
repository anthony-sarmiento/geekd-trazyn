// Minimal Discord REST client (no gateway connection needed — everything runs on Vercel).
import { q } from './db.js';

const API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10'; // overridable for local testing
export const GREEN = 0x39ff88, AMBER = 0xffcf4a, RED = 0xff4a5a;

export async function discord(method, path, body, attempt = 0) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 429 && attempt < 2) { // rate limited: wait as told, then retry
    const { retry_after = 1 } = await res.json().catch(() => ({}));
    await new Promise(r => setTimeout(r, Math.min(retry_after, 5) * 1000));
    return discord(method, path, body, attempt + 1);
  }
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Discord ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

/** Replace the bot's reply to an interaction (used after a deferred response). */
export const editOriginal = (token, body) =>
  discord('PATCH', `/webhooks/${process.env.DISCORD_CLIENT_ID}/${token}/messages/@original`, body);

export async function sendDM(userId, embed) {
  const channel = await discord('POST', '/users/@me/channels', { recipient_id: userId });
  return discord('POST', `/channels/${channel.id}/messages`, { embeds: [embed] });
}

/**
 * Send queued DMs (out of stock, back in stock, shipped, arrived). Rows are claimed atomically so a
 * message is never sent twice, even if two requests deliver at the same time.
 */
export async function deliverOutbox(limit = 25) {
  if (!process.env.DISCORD_TOKEN) return { sent: 0, failed: 0 };
  const rows = await q(`
    UPDATE outbox SET status='sending' WHERE id IN (
      SELECT id FROM outbox
      WHERE status='pending' OR (status='sending' AND created_at < now() - interval '5 minutes')
      ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
    RETURNING *`, [limit]);
  let sent = 0, failed = 0;
  for (const m of rows.sort((a, b) => a.id - b.id)) {
    try {
      await sendDM(m.discord_id, { color: m.tone === 'out' ? RED : GREEN, title: '⟁ Canoptek Wraith', description: m.message });
      await q(`UPDATE outbox SET status='sent' WHERE id=$1`, [m.id]);
      sent++;
    } catch (e) {
      // 50007 = the user has DMs closed; nothing we can do.
      await q(`UPDATE outbox SET status='failed', error=$2 WHERE id=$1`, [m.id, e.message.slice(0, 500)]);
      failed++;
    }
  }
  return { sent, failed };
}
