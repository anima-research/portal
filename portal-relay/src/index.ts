#!/usr/bin/env node
/**
 * Portal relay — CLI entry point.
 *
 * Environment:
 *   DISCORD_TOKEN           Required. The single bot token fronting all personas.
 *   PORTAL_IDENTITY         Required. Path to the identity JSON (id/displayName/avatar/token).
 *   PORTAL_PERMISSIONS      Required. Path to the permissions JSON (per-persona capability policy).
 *   PORTAL_INVITES          Optional. Path to the invites JSON. When set, agents may
 *                           self-register via `register` (invite = access-rights template).
 *   PORTAL_INVITE_MINTERS   Optional. Comma-separated persona ids allowed to machine-mint
 *                           single-use channel-scoped invites via the mint_invite RPC
 *                           (spawner/daemon door). Empty or unset = RPC disabled (fail closed).
 *   PORTAL_AVATAR_BASE_URL  Base URL for relative persona avatar filenames.
 *   PORTAL_WATCH_CONFIG     Hot-reload identity/permissions on file edit (default true).
 *   PORTAL_ROLE_POOL_SIZE / PORTAL_ROLE_POOL_PREFIX  Per-guild role pool (default 50 / "portal-").
 *   PORTAL_WS_PORT          WS gateway port (default 8790, bound to 127.0.0.1).
 *   PORTAL_WEBHOOK_POOL     Webhooks per hot channel (default 1).
 *   PORTAL_HEARTBEAT_MS     Heartbeat interval (default 30000).
 *   PORTAL_SESSION_LOG      Log gateway session lifecycle — identify (with
 *                           ready time), resume, register, close (code +
 *                           age), heartbeat reaps — to stderr. Default on;
 *                           'false' disables.
 *   DISCORD_GUILD_ID        Optional comma-separated guild allow-list. With
 *                           PORTAL_GUILDS set it is only the first-run seed.
 *   PORTAL_GUILDS           Optional path to a persisted guild allow-list JSON
 *                           ({"guildIds":[...]}). Enables runtime editing via the
 *                           admin panel (super-admin only). Seeded from
 *                           DISCORD_GUILD_ID when the file doesn't exist. When
 *                           active, an EMPTY list denies all guilds (fail closed).
 *   PORTAL_READSTATE        Optional path to persist per-persona read-state
 *                           (watermarks, pending pings, ambient tallies). Enables
 *                           offline catch-up surviving restarts. Tune retention with
 *                           PORTAL_READSTATE_PINGS_CAP (default 500) and
 *                           PORTAL_READSTATE_CHANNELS_CAP (default 1000).
 *
 *   Admin panel / HTTP API (RFC-005) — all gated on PORTAL_ADMIN_ENABLED=true:
 *   PORTAL_ADMIN_ENABLED         Set "true" to enable the admin HTTP API.
 *   PORTAL_ADMIN_PORT            Admin API port, bound to 127.0.0.1 (default 8791).
 *   PORTAL_OAUTH_CLIENT_ID       Discord OAuth2 app client id (required).
 *   PORTAL_OAUTH_CLIENT_SECRET   Discord OAuth2 app client secret (required).
 *   PORTAL_OAUTH_REDIRECT_URI    Exact OAuth redirect URI (required).
 *   PORTAL_ADMIN_POST_LOGIN_URL  Where to send the browser post-login (default "/").
 *   PORTAL_SUPERADMINS           Comma-separated Discord user ids (operator super-admins).
 *   PORTAL_ADMIN_SESSION_TTL_MS  Session TTL in ms (default 1800000 = 30 min).
 *   PORTAL_ADMIN_AUDIT           Append-only audit log path, JSONL (required).
 *   PORTAL_ADMIN_COOKIE_INSECURE Set "true" to drop the cookie Secure flag (local dev only).
 *
 *   Sign-in with an Archipelago identity (src/archipelago.ts):
 *   PORTAL_ARCHIPELAGO      Optional JSON. Agents holding an aid1 token from a listed
 *                           home node get an invite at POST /archipelago/invite (on the
 *                           admin API's listener, so that must be on, and the proxy must
 *                           route the path to it):
 *                             { "audience": "<this relay's audience id at the node>",
 *                               "issuers": { "<node domain>": {} },   // or { "key": "ed25519:…" } to pin
 *                               "guildId": "<guild>", "roles": ["<access role>"],
 *                               "inviteTtlHours": 24 }
 *                           The invite carries those roles and is bound to the token's
 *                           subject: one persona per agent, re-issued on a later sign-in.
 *
 *   Voice (RFC-006):
 *   ELEVENLABS_KEY          Optional. Enables voice transcription (voice_join,
 *                           Scribe v2 realtime). Unset ⇒ voice RPCs return UNAVAILABLE.
 *   PORTAL_VOICE_REGISTRY   Optional. Path to the voice-registry JSON (speaker → voice).
 *                           With ELEVENLABS_KEY, enables the grant-checked TTS output
 *                           path (voice_speak); the relay then joins voice channels
 *                           unmuted. Unset ⇒ voice_speak returns UNAVAILABLE.
 *   PORTAL_VOICE_OUTPUT     Optional. "ungoverned" is the explicit operator opt-in for
 *                           floor-less rooms (carrier gate is the only physics). Any
 *                           other value (or unset) = refuse-all: with no floor service
 *                           deployed every voice_speak refuses, fail closed.
 */
import { loadConfig } from './config.js';
import { Relay } from './relay.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const relay = new Relay(config);
  await relay.start();

  const shutdown = () => {
    console.error('[portal-relay] shutting down');
    relay.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[portal-relay] fatal:', err);
  process.exit(1);
});
