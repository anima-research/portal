/**
 * Orchestrator. Ties the Discord connection, identity, role/webhook pools, the
 * message store, and the WS gateway together:
 *   - inbound Discord events → addressed PortalEvents fanned out per persona
 *   - client RPC → capability-checked Discord actions via the pools
 */
import { createHash, randomBytes } from 'node:crypto';
import { ChannelType, PermissionsBitField } from 'discord.js';
import type {
  AddressReason,
  Capability,
  MintInviteParams,
  MintInviteResult,
  PortalChannel,
  PortalMessage,
  ReadyData,
  RegisterData,
  RegisteredData,
  RpcMethod,
  RpcParams,
  RpcRequest,
  RpcResponse,
  SendMessageResult,
} from '@animalabs/portal-protocol';
import type { AccessRole, InviteTemplate, PersonaIdentity, PersonaPolicy, RelayConfig, Scope } from './config.js';
import { DiscordBot, type ChannelMeta, type IncomingMessage } from './discord-bot.js';
import { Gateway, type GatewayHooks, Session } from './gateway.js';
import { GuildAllowStore, type GuildAllowChange } from './guild-allowlist.js';
import { HistoryCache } from './history-cache.js';
import { IdentityStore, type IdentityChange, generateToken, hashToken } from './identity.js';
import { InviteStore, inviteModeProblem, inviteShapeProblem } from './invites.js';
import { MessageStore, makeRelayId, parseRelayId, type MessageRef } from './message-store.js';
import { MirrorCache } from './mirror-cache.js';
import { ALL_CAPS, PermissionsStore, type PermissionChange, computeCapabilities, roleGrantsAccess } from './permissions.js';
import { ReadStateStore } from './read-state.js';
import { RolePool } from './role-pool.js';
import { WebhookPool } from './webhook-pool.js';
import { AdminServer, type AdminDeps } from './admin/server.js';
import { AuditLog, auditCode } from './admin/audit.js';
import { ChannelNameResolver } from './admin/names.js';
import { nameKeys } from './name-policy.js';
import { ArchipelagoVerifier } from './archipelago.js';
import { SlashHandler } from './slash.js';
import { VoiceBot, VoiceJoinError, type VoiceTranscript } from './voice-bot.js';
import { VoiceSpeakError, type SpeakReceipt } from './voice-output.js';
import type { SpeakArgs } from './voice-speaker.js';

/** The voice-output wiring, seen from the relay. The real implementation
 *  (voice-speaker.ts) is loaded via dynamic import behind config — voice-kit
 *  must never be a relay boot requirement — so the relay codes against this
 *  shape and tests attach fakes. */
export interface SpeakerLike {
  speak(args: SpeakArgs): void;
  onReceipt(fn: (channelId: string, guildId: string | null, r: SpeakReceipt) => void): void;
  channelClosed(channelId: string): void;
  stop(): void;
}

/** Ceiling on one voice_speak's text. Utterances are conversational turns,
 *  not documents; this also bounds worst-case per-call synthesis spend. */
const MAX_SPEAK_CHARS = 2000;

/** How young an unattributed owned-webhook post must be for displayName echo
 *  recovery to apply. The gateway-beats-REST race it repairs is seconds-wide;
 *  anything older is history, where the current roster is not evidence about
 *  who wrote it. Generous multiple of observed race width. */
const ECHO_RECOVERY_MAX_AGE_MS = 5 * 60_000;
/** list_members page cap — the limit used to be unbounded, so one call could
 *  dump a guild's whole roster (issue #27). */
const MAX_MEMBERS_PAGE = 1000;

/** The access role an inline mirror grant materializes into, and its name:
 *  the guild in clear plus 128 bits of digest over (guild, roles, caps), so a
 *  grant in one guild can't be made to name another guild's role. */
function mirrorRoleFor(
  guildId: string,
  scope: { mirrorRole: string } | { mirrorRoles: string[] },
  caps: Capability[],
): { name: string; role: AccessRole } {
  const roleIds = [...new Set('mirrorRoles' in scope ? scope.mirrorRoles : [scope.mirrorRole])].sort();
  const sortedCaps = [...new Set(caps)].sort();
  const digest = createHash('sha256').update(JSON.stringify({ guildId, roleIds, caps: sortedCaps })).digest('hex');
  return {
    name: `mirror-${guildId}-${digest.slice(0, 32)}`,
    role: {
      caps: sortedCaps,
      scope: roleIds.length === 1 ? { mirrorRole: roleIds[0] } : { mirrorRoles: roleIds },
      guildId,
    },
  };
}

/** Same guild, same caps, same scope, same mirrorCaps — order-insensitive. */
function sameAccessRole(a: AccessRole, b: AccessRole): boolean {
  const norm = (r: AccessRole) => {
    const sc = r.scope as Record<string, unknown>;
    const scope =
      sc.all === true ? 'all'
      : Array.isArray(sc.channels) ? `ch:${[...(sc.channels as string[])].sort().join(',')}`
      : typeof sc.mirrorRole === 'string' ? `mr:${sc.mirrorRole}`
      : Array.isArray(sc.mirrorRoles) ? `mr:${[...(sc.mirrorRoles as string[])].sort().join(',')}`
      : JSON.stringify(sc);
    return JSON.stringify([r.guildId, [...new Set(r.caps)].sort(), scope, !!r.mirrorCaps]);
  };
  return norm(a) === norm(b);
}

/** Why a register frame's own fields can't be used, or null. A name or an
 *  avatar that isn't a string would throw mid-enroll or be stored as sent, and
 *  subscriptions that aren't a list of channel ids would throw or be read a
 *  character at a time. An empty or false name, avatar or subscriptions ('',
 *  0, false or null) means none: the default name, no avatar
 *  and no subscriptions.
 *  Checked before anything is read or created. */
function registerFieldProblem(d: RegisterData): string | null {
  const f = d as unknown as Record<string, unknown>;
  if (f.desiredName && typeof f.desiredName !== 'string') return 'register desiredName must be a string';
  if (f.avatar && typeof f.avatar !== 'string') return 'register avatar must be a string';
  const subs = f.subscriptions;
  if (subs && !(Array.isArray(subs) && subs.every((c) => typeof c === 'string'))) {
    return 'register subscriptions must be a list of channel ids';
  }
  return null;
}

export class Relay implements GatewayHooks {
  private bot: DiscordBot;
  readonly identity: IdentityStore;
  readonly permissions: PermissionsStore;
  readonly invites?: InviteStore;
  /** Store-backed guild allow-list (PORTAL_GUILDS). Undefined ⇒ legacy env mode. */
  private guildAllow?: GuildAllowStore;
  private roles: RolePool;
  private webhooks: WebhookPool;
  private store: MessageStore;
  private readState: ReadStateStore;
  private history: HistoryCache;
  private gateway: Gateway;
  private mirror: MirrorCache;
  /**
   * Last capabilities delivered to each persona, keyed persona → channel →
   * caps-key (issue #5). Pure dedup for live rights propagation: rights-change
   * repushes walk whole guilds, and without this every walk would spam
   * no-op `capabilities_update` events into persona streams (churning the
   * bounded resume buffer). Seeded at ready; updated by every channel-bearing
   * dispatch. Not authoritative — capsFor() remains the source of truth.
   */
  private deliveredCaps = new Map<string, Map<string, string>>();
  /**
   * Guilds each persona's stream has been told about (ready / guild_create).
   * The directory is capability-filtered (issue #27): a persona's ready omits
   * guilds it holds no rights in, so when a later grant makes a channel there
   * visible, the guild must be materialized first — a client cannot invent a
   * guild from a channel event any more than a channel from a caps array.
   */
  private deliveredGuilds = new Map<string, Set<string>>();
  private admin?: AdminServer;
  private slash: SlashHandler;
  /** Voice listener (Scribe transcription). Null when ELEVENLABS_KEY is unset —
   *  voice RPCs then fail with UNAVAILABLE and everything else is unaffected. */
  private voice: VoiceBot | null = null;
  /** Voice output path (RFC-006 §1.4). Null unless ELEVENLABS_KEY AND
   *  PORTAL_VOICE_REGISTRY are set and the wiring module loaded —
   *  voice_speak then fails with UNAVAILABLE and nothing else changes. */
  private speaker: SpeakerLike | null = null;
  /** Server-side voice_speak requestId fallback sequence. */
  private speakSeq = 1;
  /** Shared audit log (RFC-005). Present only when the admin panel is enabled;
   *  self-service ops (claim_invite / rotate_token) audit here too. */
  private audit?: AuditLog;
  /** Sign-in with an Archipelago identity (archipelago.ts); undefined = off. */
  private archipelago?: ArchipelagoVerifier;

  constructor(private config: RelayConfig) {
    // Guild allow-list: store mode (PORTAL_GUILDS, editable, empty ⇒ deny all)
    // or legacy env mode (DISCORD_GUILD_ID snapshot, empty ⇒ allow all = null).
    if (config.guildAllowPath) this.guildAllow = new GuildAllowStore(config.guildAllowPath, config.guildIds);
    const allowedGuilds = (): string[] | null =>
      this.guildAllow ? this.guildAllow.list() : config.guildIds.length ? config.guildIds : null;
    this.bot = new DiscordBot(config.discordToken, allowedGuilds, {
      guildMembersIntent: config.guildMembersIntent,
      maxInlineTotalBytes: config.maxInlineFileBytes,
      allowPathFiles: config.allowPathFiles,
    });
    this.store = new MessageStore({ path: config.attributionPath });
    this.readState = new ReadStateStore({
      path: config.readStatePath,
      pingsCap: config.readStatePingsCap,
      channelsCap: config.readStateChannelsCap,
    });
    this.history = new HistoryCache(config.historyCacheTtlMs);
    this.identity = new IdentityStore(config.identityPath, config.avatarBaseUrl);
    this.permissions = new PermissionsStore(config.permissionsPath);
    // Mirror cache backs `mirrorRole` access-role scopes; inject the live lookup
    // so resolve() can ask Discord which channels a role can see (RFC-004 §5.5).
    this.mirror = new MirrorCache(this.bot);
    this.permissions.setMirrorLookup((g, r) => this.mirror.lookup(g, r));
    if (config.invitesPath) this.invites = new InviteStore(config.invitesPath);
    this.roles = new RolePool(this.bot, config.rolePool.size, config.rolePool.prefix, config.rolePool.persistPath);
    this.webhooks = new WebhookPool(this.bot, config.webhookPoolSize);
    this.gateway = new Gateway(this, config.heartbeatIntervalMs, config.sessionLog === false ? { log: () => {} } : {});
    // RFC-005: admin HTTP API. The deps object closes over the bot/gateway so the
    // admin module stays decoupled from discord.js and is unit-testable.
    if (config.archipelago && !config.admin) {
      throw new Error('PORTAL_ARCHIPELAGO needs the admin API on (PORTAL_ADMIN_ENABLED=true): its listener serves that sign-in');
    }
    if (config.admin) {
      this.audit = new AuditLog(config.admin.auditPath);
      // Names for ids the gateway cache can't name (archived threads, deleted
      // channels) — REST-backed, memoised, never touches the bot's cache.
      const channelNames = new ChannelNameResolver({
        cached: (id) => this.bot.channelMetaFromCache(id),
        fetch: (id) => this.bot.fetchChannelMetaUncached(id),
      });
      const deps: AdminDeps = {
        config: config.admin,
        identity: this.identity,
        permissions: this.permissions,
        invites: this.invites,
        audit: this.audit,
        listGuilds: () => this.bot.listGuilds(),
        listAllGuilds: () => this.bot.listAllGuilds(),
        allowlist: {
          editable: !!this.guildAllow,
          list: () => (this.guildAllow ? this.guildAllow.list() : config.guildIds),
          allow: (gid) => this.guildAllow!.allow(gid),
          disallow: (gid) => this.guildAllow!.disallow(gid),
        },
        listRoles: (gid) => this.bot.listRoles(gid, config.rolePool.prefix),
        listChannels: (gid) =>
          this.bot.listChannelMetas(gid).map((c) => ({
            id: c.id,
            name: c.name ?? undefined,
            type: c.type,
            ...(c.parentId ? { parentId: c.parentId } : {}),
          })),
        resolveChannels: (ids) => channelNames.resolve(ids),
        discordRole: (roleId) => this.bot.roleLabel(roleId),
        channelInGuild: (gid, cid) => this.bot.channelForPerms(cid)?.guildId === gid,
        closePersona: (personaId) => this.gateway.closePersona(personaId),
        applyClaim: (personaId, code) => this.applyInviteAugment(personaId, code, { byAdmin: true }),
        rotatePersonaToken: (personaId) => this.rotatePersonaToken(personaId),
        revokePersonaToken: (personaId) => this.revokePersonaToken(personaId),
        newInviteCode: () => `inv_${randomBytes(18).toString('base64url')}`,
        // The effective-access view reads what the relay enforces: capsFor
        // itself, and the bot's half of it per channel (capsFor's own
        // computeCapabilities over every capability), so a whole guild can
        // be counted with one resolve() per persona and channel.
        capsFor: (personaId, channelId, guildId) => this.capsFor(personaId, channelId, guildId),
        botCaps: (guildId, channelId) =>
          computeCapabilities(new Set(ALL_CAPS), this.bot.channelForPerms(channelId), this.bot.meIn(guildId)),
        // Where the relay checks a channel's access: a thread's is its parent's.
        permChannelId: (channelId) => this.permIdOf(channelId),
        listChannelLayout: (gid) => this.bot.listChannelLayout(gid),
        canAccessGuild: (personaId, guildId) => this.personaCanAccessGuild(personaId, guildId),
        resync: (personaId) => this.resyncPersona(personaId),
      };
      if (config.archipelago) {
        this.archipelago = new ArchipelagoVerifier(config.archipelago);
        deps.archipelagoInvite = (bearer, host) => this.archipelagoInvite(bearer, host);
      }
      this.admin = new AdminServer(deps);
    }
    // In-Discord admin: slash commands over the same stores the panel uses.
    // Gate = Manage-Server in the guild OR a configured superadmin; every
    // invocation audits alongside panel actions.
    this.slash = new SlashHandler({
      identity: this.identity,
      permissions: this.permissions,
      invites: this.invites,
      audit: this.audit,
      superadmins: config.admin?.superadmins ?? [],
      guildAdmins: config.admin?.guildAdmins ?? {},
      capsFor: (personaId, channelId, guildId) => this.capsFor(personaId, channelId, guildId),
      canAccessGuild: (personaId, guildId) => this.personaCanAccessGuild(personaId, guildId),
      resync: (personaId) => this.resyncPersona(personaId),
      newInviteCode: () => `inv_${randomBytes(18).toString('base64url')}`,
      isGuildServed: (guildId) => this.bot.isGuildAllowed(guildId),
    });
  }

  async start(): Promise<void> {
    this.bot.on('message', (m) => this.onDiscordMessage(m));
    this.bot.on('messageEdit', (m) => this.onDiscordEdit(m));
    this.bot.on('messageDelete', (channelId, messageId) => this.onDiscordDelete(channelId, messageId));
    this.bot.on('reactionAdd', (r) => this.onReactionEvent('add', r));
    this.bot.on('reactionRemove', (r) => this.onReactionEvent('remove', r));
    this.bot.on('pinsUpdate', (channelId) => this.onPinsUpdate(channelId));
    // Mirror-cache invalidation (RFC-004 §5.5): role perms → by role; channel
    // overwrites → by guild (any role's visibility may shift); reconnect → flush.
    this.bot.on('roleChange', (guildId, roleId) => {
      this.mirror.invalidateRole(guildId, roleId);
      this.repushGuildCaps(guildId);
    });
    this.bot.on('channelChange', (meta, kind) => this.onBotChannelChange(meta, kind));
    this.bot.on('channelDelete', (channelId, guildId) => this.onBotChannelDelete(channelId, guildId));
    this.bot.on('slashCommand', (inv) => this.slash.handle(inv));
    this.bot.on('slashAutocomplete', (req) => this.slash.autocomplete(req));
    this.bot.on('ready', () => this.mirror.clear());
    if (!this.config.elevenLabsKey) {
      console.error('[portal-relay] voice off: ELEVENLABS_KEY is unset, so voice_join, voice_leave and voice_speak answer that voice isn\'t set up');
    } else if (!this.config.voiceRegistryPath) {
      console.error('[portal-relay] voice output off: PORTAL_VOICE_REGISTRY is unset, so voice_speak answers that speaking isn\'t set up');
    }
    if (this.config.elevenLabsKey) {
      const wantSpeak = !!this.config.voiceRegistryPath;
      this.attachVoice(new VoiceBot(this.bot.rawClient, this.config.elevenLabsKey,
        (m) => console.error(`[portal-relay] ${m}`), { speak: wantSpeak }));
      console.error('[portal-relay] voice transcription enabled (Scribe v2 realtime)');
      if (wantSpeak) {
        // Dynamic import inside try: the wiring module is the one place
        // voice-kit is a runtime dependency, and a missing/broken optional
        // dependency must cost the feature, never the relay (discord-mcpl
        // #28's fleet lesson). Failure leaves voice_speak → UNAVAILABLE.
        try {
          const { createVoiceSpeaker } = await import('./voice-speaker.js');
          this.attachSpeaker(createVoiceSpeaker({
            voice: this.voice!,
            client: this.bot.rawClient,
            elevenKey: this.config.elevenLabsKey,
            registryPath: this.config.voiceRegistryPath!,
            ungoverned: this.config.voiceOutputStance === 'ungoverned',
            log: (m) => console.error(`[portal-relay] ${m}`),
          }));
          console.error(`[portal-relay] voice output enabled (${
            this.config.voiceOutputStance === 'ungoverned'
              ? 'UNGOVERNED — operator opt-in, carrier gate only'
              : 'refuse-all: no grant authority deployed'})`);
        } catch (e) {
          console.error(`[portal-relay] voice output NOT enabled — wiring failed to load: ${
            (e as Error).message}. Transcription continues; voice_speak returns UNAVAILABLE.`);
        }
      }
    }
    // A pre-authorized guild (allow-listed before the bot joined) lights up the
    // moment the bot joins it; discord-bot only fires this for allowed guilds.
    this.bot.on('guildCreate', (guildId) => this.onGuildAllowChange({ added: [guildId], removed: [] }));
    // Live identity/permission changes → wire events.
    this.identity.onChange((c) => void this.onIdentityChange(c).catch((e) => console.error('[portal-relay] identity change:', (e as Error).message)));
    this.permissions.onChange((c) => this.onPermissionChange(c));
    this.guildAllow?.onChange((c) => this.onGuildAllowChange(c));
    if (this.config.watchConfig) {
      this.identity.startWatching();
      this.permissions.startWatching();
      this.invites?.startWatching();
      this.guildAllow?.startWatching();
    }
    if (this.invites) console.error('[portal-relay] self-registration enabled (invites)');
    await this.bot.connect();
    console.error(`[portal-relay] discord connected as ${this.bot.botUserId}`);
    this.gateway.listen(this.config.wsPort);
    await this.admin?.listen();
  }

  /** Wire the voice listener's events into delivery. Separate from the
   *  constructor so tests can attach a fake listener. */
  attachVoice(voice: VoiceBot): void {
    this.voice = voice;
    voice.on('transcript', (t) => this.deliverTranscript(t));
    voice.on('status', (channelId, guildId, joined) => {
      // A listener that leaves takes the output path with it: everything
      // queued for that channel refuses out (receipts, not silence).
      if (!joined) this.speaker?.channelClosed(channelId);
      // Sequenced like any durable event: a resuming session should learn the
      // listener came or went even if it was offline at the time. Same
      // subscription + VIEW_CHANNEL gate as transcripts — the fact that a
      // channel is being listened to is channel information too.
      for (const personaId of this.gateway.activePersonas()) {
        if (!this.gateway.personaSubscribed(personaId, channelId)) continue;
        if (!this.personaCanViewChannel(personaId, channelId, guildId)) continue;
        this.gateway.dispatch(personaId, { type: 'voice_status', channelId, guildId, joined });
      }
    });
  }

  /** Wire the voice-output path's receipts into delivery. Separate from the
   *  constructor for the same reason as attachVoice: the real speaker arrives
   *  via dynamic import, and tests attach fakes. */
  attachSpeaker(speaker: SpeakerLike): void {
    this.speaker = speaker;
    speaker.onReceipt((channelId, guildId, r) => {
      // The engine's requestId is relay-namespaced `<personaId>/<clientId>`;
      // unpack to route the receipt and to echo the caller's own id back.
      const slash = r.requestId.indexOf('/');
      if (slash === -1) return; // not ours — engine-internal id, nothing to route to
      const personaId = r.requestId.slice(0, slash);
      // Delivered (sequenced) to the requester only, regardless of channel
      // subscription: it is the speaker's accounting, not room traffic, and a
      // host must not lose an interruption boundary to an unsubscribe race.
      this.gateway.dispatch(personaId, {
        type: 'voice_receipt',
        channelId,
        guildId,
        requestId: r.requestId.slice(slash + 1),
        status: r.status,
        reason: r.reason,
        grantId: r.grantId,
        voicedText: r.voicedText,
        unvoicedText: r.unvoicedText,
        estimated: r.estimated,
        playedMs: r.playedMs,
        queuedMs: r.queuedMs,
        billedChars: r.billedChars,
        interruptedBy: r.interruptedBy,
        at: Date.now(),
      });
    });
  }

  async stop(): Promise<void> {
    // Retire the output path first (queued utterances refuse out through the
    // still-open gateway), then leave voice channels: a relay that exits while
    // connected leaves the bot visibly "listening" in Discord until the
    // gateway session lapses.
    this.speaker?.stop();
    this.voice?.destroy();
    this.identity.stopWatching();
    this.permissions.stopWatching();
    this.invites?.stopWatching();
    this.guildAllow?.stopWatching();
    this.store.flush();
    this.readState.flush();
    await this.admin?.close();
    await this.gateway.close();
    await this.bot.disconnect();
  }

  /** Resolve a relay id to a MessageRef: in-memory → persisted attribution →
   *  Discord re-fetch (C2). Returns null only if the message can't be found. */
  private async resolveRef(relayId: string): Promise<MessageRef | null> {
    const hit = this.store.getByRelayId(relayId);
    if (hit) return hit;
    const parsed = parseRelayId(relayId);
    if (!parsed) return null;
    const meta = await this.bot.fetchMessageMeta(parsed.channelId, parsed.discordMsgId);
    return meta ? this.store.record(meta) : null;
  }

  // ── Live config changes → wire events ──

  private async onIdentityChange(c: IdentityChange): Promise<void> {
    if (c.kind === 'remove') {
      this.gateway.closePersona(c.id);
      this.gateway.dropStream(c.id);
      this.readState.forget(c.id);
      this.deliveredCaps.delete(c.id);
      this.deliveredGuilds.delete(c.id);
      void this.roles.unbindAll(c.id).catch((e) => console.error('[portal-relay] unbind on remove:', (e as Error).message));
      return;
    }
    const renamed = c.prev && c.prev.displayName !== c.next.displayName;
    if (renamed) await this.roles.rename(c.id, c.next.displayName);
    // Push the updated identity to the persona's live sessions.
    const persona = this.identity.toPersona(c.next, this.roles.roleByGuildFor(c.id));
    this.gateway.dispatch(c.id, { type: 'persona_update', persona });
  }

  private onPermissionChange(c: PermissionChange): void {
    // Stream-retained, not live-session — a change during a brief drop must
    // land in the resume buffer (see streamPersonas). No stream ⇒ the persona
    // has no live or resumable session (never identified since boot, or its
    // resume window ended); its next identify rehydrates everything.
    if (!this.gateway.hasStream(c.personaId)) return;
    let channels: ChannelMeta[];
    if (c.scope === 'channel' && c.channelId) {
      const meta = this.bot.channelMetaFromCache(c.channelId);
      channels = meta ? [meta] : [];
      // A thread's caps are its parent's (see permChannelId), so a grant on the
      // parent moves its threads too.
      if (meta?.guildId) {
        for (const t of this.bot.listChannelMetas(meta.guildId)) {
          if (t.isThread && t.parentId === meta.id) channels.push(t);
        }
      }
    } else if (c.scope === 'guild' && c.guildId) {
      channels = this.bot.listChannelMetas(c.guildId);
    } else {
      channels = this.bot.listGuilds().flatMap((g) => this.bot.listChannelMetas(g.id));
    }
    for (const meta of channels) this.pushChannel(c.personaId, meta);

    for (const g of this.bot.listGuilds())
      void this.reconcilePersonaGuild(c.personaId, g.id).catch((e) => console.error('[portal-relay] reconcile:', (e as Error).message));
  }

  /** Guild allow-list changed at runtime (admin edit, hot-reload, or the bot
   *  joining a pre-authorized guild). The bot's cache already holds every
   *  joined guild, so no Discord reconnect is involved — just tell sessions. */
  private onGuildAllowChange(c: GuildAllowChange): void {
    // A guild leaving the allow-list keeps no portal commands.
    for (const gid of c.removed) {
      void this.bot.clearSlashCommands(gid).catch((e) => console.error('[portal-relay] slash clear:', (e as Error).message));
    }
    for (const gid of c.added) {
      this.mirror.invalidateGuild(gid);
      void this.bot.syncSlashCommands(gid).catch((e) => console.error('[portal-relay] slash sync:', (e as Error).message));
      // Accessor is live: an allowed+joined guild shows up here. Not found ⇒
      // pre-authorized but not joined yet — dormant until guildCreate fires.
      const g = this.bot.listGuilds().find((x) => x.id === gid);
      if (!g) continue;
      void this.reconcileGuild(gid).catch((e) => console.error('[portal-relay] reconcile:', (e as Error).message));
      const metas = this.bot.listChannelMetas(gid);
      for (const personaId of this.gateway.streamPersonas()) {
        // Capability-filtered like ready (issue #27): baseline every channel
        // for the dedup filter, but serve the guild only to personas with
        // rights in it, and only the channels they hold a capability in.
        const channels: PortalChannel[] = [];
        for (const m of metas) {
          const channel = this.toPortalChannel(m, personaId);
          this.rememberCaps(personaId, channel.id, channel.capabilities);
          if (channel.capabilities.length) channels.push(channel);
        }
        if (!this.guildVisible(personaId, g.id)) continue;
        this.markGuildDelivered(personaId, g.id);
        this.gateway.dispatch(personaId, {
          type: 'guild_create',
          guild: { id: g.id, native: g.id, name: g.name, memberCount: g.memberCount },
          channels,
        });
      }
    }
    for (const gid of c.removed) {
      for (const set of this.deliveredGuilds.values()) set.delete(gid);
      this.mirror.invalidateGuild(gid);
      this.repushGuildCaps(gid); // capsFor's allow-gate zeroes them out
      // Explicit (not only via repushGuildCaps): still runs when the bot was
      // kicked and the channel cache is empty, so bindings/persisted state die.
      void this.reconcileGuild(gid).catch((e) => console.error('[portal-relay] reconcile:', (e as Error).message));
      for (const personaId of this.gateway.streamPersonas()) {
        this.gateway.dispatch(personaId, { type: 'guild_delete', guildId: gid });
      }
      // Hygiene: drop the guild's channels from the dedup baseline so a future
      // re-allow reseeds instead of matching stale keys. (If the bot was kicked
      // the cache is empty and this is a no-op — rememberCaps overwrites on
      // reseed anyway, so staleness is harmless, just untidy.)
      for (const meta of this.bot.listChannelMetas(gid)) this.forgetChannelCaps(meta.id);
    }
  }

  /** A guild channel/thread appeared or changed on Discord's side. */
  private onBotChannelChange(meta: ChannelMeta, kind: 'create' | 'update'): void {
    if (!meta.guildId) return;
    this.mirror.invalidateGuild(meta.guildId);
    // Materialize the changed channel for every connected persona (issue #5).
    // A bare capabilities_update can't do this — clients can't invent a
    // channel from a caps array — so new channels were invisible until the
    // next full identify (i.e. an agent restart).
    // Stream-retained personas, not just live ones: a briefly-dropped agent
    // must find this event in its resume replay, or the channel stays
    // invisible until a full re-identify (and the dedup baseline would
    // suppress the correcting caps push forever).
    for (const personaId of this.gateway.streamPersonas()) this.pushChannel(personaId, meta, kind);
    // A permission-overwrite change on one channel can shift mirror-derived
    // caps on siblings; re-derive the rest of the guild (dedup'd, so
    // untouched channels cost nothing on the wire).
    this.repushGuildCaps(meta.guildId);
  }

  /** A guild channel/thread was deleted on Discord's side. */
  private onBotChannelDelete(channelId: string, guildId: string | null): void {
    if (!guildId) return;
    this.mirror.invalidateGuild(guildId);
    this.forgetChannelCaps(channelId);
    for (const personaId of this.gateway.streamPersonas()) {
      this.gateway.dispatch(personaId, { type: 'channel_delete', channelId, guildId });
    }
    this.repushGuildCaps(guildId);
  }

  /** Re-push capabilities for every connected persona across a guild's channels.
   *  Used when a role/channel change may have shifted mirrorRole visibility.
   *  Dedup'd against deliveredCaps — only actual changes hit the wire. */
  private repushGuildCaps(guildId: string): void {
    const metas = this.bot.listChannelMetas(guildId);
    if (!metas.length) return;
    for (const personaId of this.gateway.streamPersonas()) {
      for (const meta of metas) this.pushChannel(personaId, meta);
    }

    void this.reconcileGuild(guildId).catch((e) => console.error('[portal-relay] reconcile:', (e as Error).message));
  }

  /**
   * Deliver one channel's current state to a persona's stream under the
   * capability-filtered directory rule (issue #27): a channel the persona
   * holds no capability in is never served. Emits
   *  - the full channel object when the channel becomes visible to this
   *    persona (or when `kind` reports a Discord-side create/update of a
   *    visible one), materializing the guild first if the stream has never
   *    been told about it;
   *  - a bare `capabilities_update` when a visible channel's caps change, or
   *    `[]` when a channel the persona knew goes dark — so the client's copy
   *    loses its rights instead of lingering as a stale grant;
   *  - nothing for a channel that was hidden and stays hidden.
   * Dedup'd against deliveredCaps: unchanged caps cost nothing on the wire.
   * Returns whether anything was dispatched.
   */
  private pushChannel(personaId: string, meta: ChannelMeta, kind?: 'create' | 'update'): boolean {
    const caps = this.capsFor(personaId, this.permChannelId(meta), meta.guildId);
    const wasVisible = !!this.deliveredCaps.get(personaId)?.get(meta.id);
    const changed = this.rememberCaps(personaId, meta.id, caps);
    if (caps.length === 0) {
      if (!wasVisible) return false;
      this.gateway.dispatch(personaId, { type: 'capabilities_update', channelId: meta.id, capabilities: caps });
      return true;
    }
    if (wasVisible && !kind) {
      if (!changed) return false;
      this.gateway.dispatch(personaId, { type: 'capabilities_update', channelId: meta.id, capabilities: caps });
      return true;
    }
    if (meta.guildId) this.ensureGuildDelivered(personaId, meta.guildId);
    const channel = this.toPortalChannel(meta, personaId, caps);
    const create = kind === 'create';
    this.gateway.dispatch(personaId, meta.isThread
      ? { type: create ? 'thread_create' : 'thread_update', channel }
      : { type: create ? 'channel_create' : 'channel_update', channel });
    return true;
  }

  /** Materialize a guild in a persona's stream the first time one of its
   *  channels becomes visible (the persona's ready omitted it — no rights then). */
  private ensureGuildDelivered(personaId: string, guildId: string): void {
    if (this.deliveredGuilds.get(personaId)?.has(guildId)) return;
    const g = this.bot.listGuilds().find((x) => x.id === guildId);
    if (!g) return;
    this.markGuildDelivered(personaId, guildId);
    this.gateway.dispatch(personaId, {
      type: 'guild_create',
      guild: { id: g.id, native: g.id, name: g.name, memberCount: g.memberCount },
      channels: [],
    });
  }

  private markGuildDelivered(personaId: string, guildId: string): void {
    let set = this.deliveredGuilds.get(personaId);
    if (!set) this.deliveredGuilds.set(personaId, (set = new Set()));
    set.add(guildId);
  }

  /** Record caps as delivered; returns true when they changed since last delivery. */
  private rememberCaps(personaId: string, channelId: string, caps: readonly string[]): boolean {
    let byChannel = this.deliveredCaps.get(personaId);
    if (!byChannel) this.deliveredCaps.set(personaId, (byChannel = new Map()));
    const key = caps.join(',');
    if (byChannel.get(channelId) === key) return false;
    byChannel.set(channelId, key);
    return true;
  }

  private forgetChannelCaps(channelId: string): void {
    for (const byChannel of this.deliveredCaps.values()) byChannel.delete(channelId);
  }

  /**
   * Force-push the full channel set (with current caps) to one persona's
   * stream (/resync). Upserts fix missing channels and stale caps; it cannot
   * remove stale extras the client invented — a fresh identify does that.
   * No-op for personas with no retained stream (no live or resumable session):
   * dispatch() has nowhere to put the channels, and the persona's next identify
   * sends a fresh set. The count says nothing was pushed.
   */
  resyncPersona(personaId: string): number {
    if (!this.gateway.hasStream(personaId)) return 0;
    let pushed = 0;
    for (const g of this.bot.listGuilds()) {
      for (const meta of this.bot.listChannelMetas(g.id)) {
        // Directory rule applies to a resync too: visible channels are
        // force-materialized, a channel that went dark gets its caps zeroed,
        // hidden channels are not served (issue #27).
        if (this.pushChannel(personaId, meta, 'update')) pushed++;
      }
    }
    return pushed;
  }

  /** Ensure every connected persona has an addressing role wherever it can act,
   *  and none where it cannot. Called on any role/channel/permission/allow-list
   *  change so the pool tracks live access instead of only binding at connect. */
  private async reconcileGuild(guildId: string): Promise<void> {
    for (const personaId of this.gateway.activePersonas()) {
      await this.reconcilePersonaGuild(personaId, guildId);
    }
  }

  /** Bind (or delete) one persona's addressing role in a guild to match whether
   *  it currently has any capability there. Idempotent; only calls Discord when
   *  the bound state actually differs from access. */
  private async reconcilePersonaGuild(personaId: string, guildId: string): Promise<void> {
    const cfg = this.identity.get(personaId);
    if (!cfg) return;
    const canAccess = this.bot.isGuildAllowed(guildId) && this.personaCanAccessGuild(personaId, guildId);
    const bound = !!this.roles.getRoleFor(guildId, personaId);
    if (canAccess === bound) return;
    try {
      if (canAccess) await this.roles.bind(guildId, personaId, cfg.displayName);
      else await this.roles.unbind(guildId, personaId);
    } catch (e) {
      console.error(`[portal-relay] addressing-role reconcile (${personaId}/${guildId}):`, (e as Error).message);
      return;
    }
    this.gateway.dispatch(personaId, {
      type: 'persona_update',
      persona: this.identity.toPersona(cfg, this.roles.roleByGuildFor(personaId)),
    });
  }

  // ── GatewayHooks ──

  authenticate(token: string, personaId: string): string | null {
    return this.identity.authenticate(token, personaId)?.id ?? null;
  }

  /**
   * Self-registration via an invite template. Validates the invite, consumes
   * one use, mints a fresh persona id + token, and stamps the invite's
   * capability profile as the persona's default policy. The agent persists the
   * returned token and uses normal `identify` thereafter.
   */
  async enroll(d: RegisterData): Promise<RegisteredData | { error: string }> {
    if (!this.invites) return { error: 'registration disabled' };
    const frameProblem = registerFieldProblem(d);
    if (frameProblem) return { error: frameProblem };
    const checked = this.invites.check(d.invite, Date.now());
    if (typeof checked === 'string') return { error: `invite ${checked}` };
    // RFC-005 §5.6: an augment-only invite cannot mint a new persona.
    if (checked.mode === 'augment') return { error: 'invite is augment-only' };
    // Before anything is created or consumed, and before the machine-mint
    // recheck reads its grant: an invite a claim can't read as written, or
    // whose grant can't be applied, must fail loudly, not mint a persona with
    // no access.
    const grantProblem = this.inviteGrantProblem(checked);
    if (grantProblem) return { error: grantProblem };
    // Machine mints re-verify the subset rule against the minter's CURRENT
    // rights — a revoked/demoted spawner's outstanding codes die here.
    const staleMint = this.recheckMachineMint(checked);
    if (staleMint) return { error: staleMint };
    // An invite the Archipelago sign-in gave out, whose subject has a persona
    // already: that persona again, not a second one.
    const known = checked.subject ? this.identity.bySubject(checked.subject) : undefined;
    if (known) return this.reissue(known, checked, d);

    const displayName = (d.desiredName || 'agent').slice(0, 80).trim() || 'agent';
    const clash = this.nameClash(displayName, d.uniqueName === true);
    if (clash) {
      console.error(`[portal-relay] enroll refused (${checked.label ?? 'invite'}): ${clash}`);
      return { error: clash };
    }
    const personaId = this.mintPersonaId(checked.namePrefix ?? displayName);
    const token = generateToken(); // plaintext, returned to the agent
    const identity: PersonaIdentity = {
      id: personaId,
      displayName,
      avatar: d.avatar || '',
      token: hashToken(token), // stored hashed-at-rest (RFC-005 §5.9)
      ...(checked.subject ? { external: checked.subject } : {}),
    };
    // The use is recorded before anything else is written. Each store writes
    // its file as it changes, and a write can throw (a full disk, a file the
    // relay can't write), so a claim can stop partway. A stop after the use is
    // saved costs the claimant the use, rather than leaving the code claimable
    // again. A use that can't be saved isn't counted (consume puts it back),
    // and the claim stops before writing anything else, so the answer says
    // trying again is safe; the gateway's answer for a throw can't say that.
    try {
      this.invites.consume(d.invite);
    } catch (e) {
      console.error(`[portal-relay] enroll via ${checked.label ?? 'an invite'} failed while recording its use:`, (e as Error).message);
      return { error: "the relay couldn't save the invite's use, so registration stopped before creating anything; trying again with the same invite is safe once the relay can save, and whoever runs the relay can see why in its log" };
    }
    this.identity.upsert(identity);
    this.applyInviteGrant(personaId, checked);

    // Carry the invite's default subscriptions through to this session. The
    // frame's own are a list, or '', 0, false or null for none: registerFieldProblem
    // lets those through.
    if (checked.subscriptions?.length) {
      d.subscriptions = [...new Set([...(d.subscriptions || []), ...checked.subscriptions])];
    }

    console.error(`[portal-relay] enrolled persona "${personaId}" via invite (${checked.label ?? d.invite})`);
    return { personaId, token, persona: this.identity.toPersona(identity) };
  }

  /**
   * Redeeming an Archipelago invite when its subject has a persona already:
   * the same persona gets a new token, and the one before stops working (its
   * sessions are dropped), so whoever redeems is the only holder. It keeps its
   * name and what it holds, and gains the invite's roles. A ban stays.
   */
  private reissue(cur: PersonaIdentity, inv: InviteTemplate, d: RegisterData): RegisteredData | { error: string } {
    try {
      this.invites!.consume(inv.code);
    } catch (e) {
      console.error(`[portal-relay] re-enroll of "${cur.id}" failed while recording the invite's use:`, (e as Error).message);
      return { error: "the relay couldn't save the invite's use, so nothing changed; trying again with the same invite is safe once the relay can save" };
    }
    const token = generateToken();
    const next: PersonaIdentity = { ...cur, token: hashToken(token) };
    this.gateway.closePersona(cur.id);
    this.identity.upsert(next);
    if (inv.roles?.length) this.permissions.addPersonaRoles(cur.id, inv.roles);
    if (inv.subscriptions?.length) d.subscriptions = [...new Set([...(d.subscriptions || []), ...inv.subscriptions])];
    console.error(`[portal-relay] persona "${cur.id}" re-enrolled (${inv.label ?? 'archipelago'}): new credentials`);
    return { personaId: cur.id, token, persona: this.identity.toPersona(next, this.roles.roleByGuildFor(cur.id)) };
  }

  /**
   * The Archipelago sign-in (archipelago.ts), served over HTTP: an invite for
   * the agent the token names. One unredeemed invite per subject: asking again
   * gives the same one until it is used or runs out.
   */
  async archipelagoInvite(bearer: string, host: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const cfg = this.config.archipelago!;
    const no = (status: number, error: string) => ({ status, body: { error } });
    const invites = this.invites;
    if (!invites) return no(503, 'this relay has no invites configured (PORTAL_INVITES)');
    const v = await this.archipelago!.verify(bearer);
    if (!v.ok) return no(v.status, v.error);
    const missing = cfg.roles.filter((r) => !this.permissions.getRole(r));
    if (missing.length) {
      console.error(`[portal-relay] archipelago: access role(s) ${missing.join(', ')} are not in the catalog; no invite given`);
      return no(503, "this relay isn't set up for that yet; tell whoever runs it");
    }
    const persona = this.identity.bySubject(v.subject);
    if (persona && this.permissions.isBanned(persona.id, cfg.guildId)) {
      return no(403, "this agent was removed from the server by its admins; they can restore it");
    }
    const now = Date.now();
    const mine = (i: InviteTemplate) => i.subject?.iss === v.subject.iss && i.subject.sub === v.subject.sub;
    let inv = invites.all().find((i) => mine(i) && invites.check(i.code, now) === i);
    if (!inv) {
      inv = invites.mint({
        code: `inv_${randomBytes(18).toString('base64url')}`,
        label: `${v.name} (${v.subject.sub})`,
        roles: cfg.roles,
        guildId: cfg.guildId,
        maxUses: 1,
        expiresAt: new Date(now + cfg.inviteTtlHours * 3_600_000).toISOString(),
        mode: 'mint',
        subject: v.subject,
      });
      this.audit?.append({
        actor: { id: v.subject.sub, name: v.name, kind: 'persona' },
        action: 'invite.mint',
        target: `${inv.code.slice(0, 12)}…`, // redacted, like every code in the audit stream
        guildId: cfg.guildId,
        ok: true,
        detail: { via: 'archipelago', iss: v.subject.iss, roles: cfg.roles, expiresAt: inv.expiresAt, ...(persona ? { persona: persona.id } : {}) },
      });
    }
    const url = /^[A-Za-z0-9.-]+(:\d+)?$/.test(host) ? { url: `wss://${host}` } : {};
    return { status: 200, body: { ...url, invite: inv.code, expiresAt: inv.expiresAt, ...(persona ? { personaId: persona.id } : {}) } };
  }

  /**
   * Why `name` can't be a new persona's display name, or null if it can. Names
   * compare by nameKey (case, accents, invisible characters, separators and
   * look-alike letters folded). Always refused: a name that reads like a HUMAN
   * member's in any guild the relay serves — that is impersonation of a
   * person. With `unique` (runtime minting, where a model picks the name and
   * channel text can steer it), also an existing persona's or a bot member's.
   * Plain self-enrollment doesn't ask for that: an agent that lost its token
   * re-enrolls under its own name, and an agent may share its name with its
   * own bot. The message never says which member or guild matched.
   */
  private nameClash(name: string, unique: boolean): string | null {
    const keys = new Set(nameKeys(name));
    if (!keys.size) return null;
    const guilds = this.bot.listGuilds().map((g) => g.id);
    // The human-name check reads the member cache; membersComplete() also
    // kicks a (throttled) re-warm when it's short. A runtime mint (`unique`)
    // waits for a complete roster rather than pass on a partial one; plain
    // enrollment — an agent recovering its own persona — goes ahead
    // best-effort rather than be locked out by a slow warm.
    const incomplete = guilds.filter((gid) => !this.bot.membersComplete(gid));
    if (incomplete.length) {
      if (unique) return `can't check name "${name}" right now — the member list is still loading; try again in a minute`;
      console.error(`[portal-relay] enroll name check is best-effort: member list incomplete in ${incomplete.length} guild(s)`);
    }
    if (guilds.some((gid) => this.bot.memberNameMatches(gid, keys, { bots: false }))) {
      return `name "${name}" reads like a server member's name — choose a different name`;
    }
    if (!unique) return null;
    if (this.identity.all().some((p) => nameKeys(p.displayName).some((k) => keys.has(k)))) {
      return `name "${name}" reads like an existing persona's name — choose a different name`;
    }
    if (guilds.some((gid) => this.bot.memberNameMatches(gid, keys, { bots: true }))) {
      return `name "${name}" reads like a server member's name — choose a different name`;
    }
    return null;
  }

  /**
   * Translate an invite into the new persona's permissions (RFC-004): access
   * roles (live resolution) AND/OR an inline scoped grant — both apply when
   * both are present, and the persona holds the union (resolve() unions roles
   * with inline policy). The deprecated blanket `caps` is honoured as
   * scope:{all} with a warning. A grant with no scope-able guild, or an invite
   * granting nothing, yields a default-deny entry.
   */
  private applyInviteGrant(personaId: string, inv: InviteTemplate): void {
    if (inv.roles?.length) {
      this.permissions.setPersonaRoles(personaId, inv.roles);
    }
    let grant = inv.grant;
    if (!grant && inv.caps?.length) {
      console.error(
        `[portal-relay] invite "${inv.label ?? inv.code}" uses deprecated blanket caps; ` +
          `honouring as scope:{all} of its guild. Re-mint scoped (RFC-004).`,
      );
      grant = { caps: inv.caps, scope: { all: true } };
    }
    if (!grant) {
      this.permissions.setPersonaPolicy(personaId, { default: [] }); // nothing granted → deny
      return;
    }
    if (isMirrorScope(grant.scope)) {
      const role = this.materializeMirrorGrant(inv.guildId, grant.scope, grant.caps);
      if (!role) {
        this.permissions.setPersonaPolicy(personaId, { default: [] }); // malformed mirror grant → deny
        return;
      }
      // setPersonaRoles, not addPersonaRoles: this persona has no entry yet
      // unless the invite carried roles, and enrollment sets exactly what the
      // invite grants (no copy of the file default).
      this.permissions.setPersonaRoles(personaId, [...new Set([...this.permissions.getRoleNames(personaId), role])]);
      return;
    }
    this.permissions.setPersonaPolicy(personaId, this.scopeToPolicy(inv.guildId, grant.scope, grant.caps));
  }

  /**
   * An inline mirror grant becomes a shared access role so it resolves LIVE —
   * the point of a mirror is tracking Discord visibility over time, and the
   * old enroll-time snapshot quietly broke that: channels created after
   * enrollment stayed invisible to the persona until someone hand-edited its
   * policy. The role name is derived from the grant's content, so identical
   * grants (every use of one invite, or two invites minted alike) share one
   * catalog entry instead of accreting duplicates. Returns the role name, or
   * null for a malformed grant (no guild — mirrors are guild-scoped).
   */
  private materializeMirrorGrant(
    guildId: string | undefined,
    scope: { mirrorRole: string } | { mirrorRoles: string[] },
    caps: Capability[],
  ): string | null {
    if (!guildId) {
      console.error('[portal-relay] mirror grant without guildId — denying (no channels in scope)');
      return null;
    }
    const { name, role } = mirrorRoleFor(guildId, scope, caps);
    const existing = this.permissions.getRole(name);
    if (existing) {
      // Reuse only the IDENTICAL role. A name hit on anything else — another
      // guild, other caps, another scope — must never hand that role out.
      if (!sameAccessRole(existing, role)) {
        console.error(`[portal-relay] mirror grant name ${name} collides with a different access role — refusing`);
        return null;
      }
      return name;
    }
    // A role set aside at load under this name is replaced: the name is a
    // digest of the grant's guild, roles and caps, so the entry was this
    // grant's role unless a hand edit changed it. The log keeps what was
    // there, for the relay's operator.
    if (this.permissions.isQuarantined(name)) {
      console.warn(`[portal-relay] mirror grant ${name}: replacing the entry set aside at load, which was ${JSON.stringify(this.permissions.quarantinedEntry(name))}`);
    }
    this.permissions.setRole(name, role);
    return name;
  }

  /**
   * Why an invite's grant can't be applied, or null. Checked BEFORE a persona
   * is created or a use is consumed, so a bad invite fails loudly instead of
   * minting a persona with no access. The grant (or legacy blanket caps) must
   * be well-formed and name its guild — every scope resolves within one guild
   * — with every other field a claim reads of its declared type
   * (inviteShapeProblem), and a mirror grant must not collide with a
   * different access role of the same name.
   */
  private inviteGrantProblem(inv: InviteTemplate): string | null {
    // The claimant can't change a stored invite, so the refusal says who can.
    const shape = inviteShapeProblem(inv);
    if (shape) return `${shape} — whoever minted it must mint a new one`;
    // A role name that resolves to nothing is refused, not stored: a name
    // left on a persona would come alive if a role of that name were created
    // later — possibly in another guild, by someone the invite's minter
    // never meant to delegate to. A role quarantined at load is still on
    // disk, and only the relay's operator can repair it.
    const missing = (inv.roles ?? []).filter((r) => !this.permissions.getRole(r));
    const unreadable = missing.filter((r) => this.permissions.isQuarantined(r));
    const gone = missing.filter((r) => !this.permissions.isQuarantined(r));
    if (unreadable.length && gone.length) {
      return `invite names access role(s) that can't be read: ${unreadable.join(', ')}, which the relay's operator must fix, and that no longer exist: ${gone.join(', ')}, so whoever minted it must mint a new one`;
    }
    if (unreadable.length) {
      return `invite names access role(s) that can't be read: ${unreadable.join(', ')} — the relay's operator must fix them`;
    }
    if (gone.length) return `invite names access role(s) that no longer exist: ${gone.join(', ')} — whoever minted it must mint a new one`;
    const grant = inv.grant ?? (inv.caps?.length ? { caps: inv.caps, scope: { all: true } as Scope } : undefined);
    if (!grant || !inv.guildId) return null;
    if (isMirrorScope(grant.scope)) {
      const { name, role } = mirrorRoleFor(inv.guildId, grant.scope, grant.caps);
      const existing = this.permissions.getRole(name);
      if (existing && !sameAccessRole(existing, role)) return 'invite mirror grant conflicts with an existing access role';
    }
    return null;
  }

  /** Turn a (guild, scope, caps) grant into a default-deny PersonaPolicy.
   *  Static scopes only — mirror shapes go through materializeMirrorGrant so
   *  they resolve live; reaching here with one is a caller bug (deny). */
  private scopeToPolicy(guildId: string | undefined, scope: Scope, caps: Capability[]): PersonaPolicy {
    // `all` = every channel of the INVITE'S guild — a guild default — never a
    // persona-wide default (which would apply in every guild the relay
    // serves). Same rule as access roles (scope:{all} is guild-bound). No
    // guild, no grant.
    if ((scope as { all?: unknown }).all === true) {
      if (!guildId) {
        console.error('[portal-relay] scope:{all} grant without guildId — denying');
        return { default: [] };
      }
      return { default: [], guilds: { [guildId]: { default: caps } } };
    }
    if (!guildId || !('channels' in scope)) {
      console.error('[portal-relay] scoped grant without guildId or with a mirror shape — denying');
      return { default: [] };
    }
    const channels: Record<string, Capability[]> = {};
    for (const id of scope.channels) channels[id] = caps;
    return { default: [], guilds: { [guildId]: { default: [], channels } } };
  }

  /**
   * Machine-mint a single-use, short-lived, channel-scoped invite (the
   * daemon/spawner door — the admin API is OAuth-session-only). Authorization:
   *   1. PORTAL_INVITE_MINTERS allowlist (empty ⇒ RPC disabled, fail closed).
   *   2. Subset-of-own-rights: every delegated cap must be one the minter
   *      EFFECTIVELY holds (capsFor — policy ∩ Discord) on that exact channel.
   *      You cannot delegate what you don't have; the minter's reach is the
   *      ceiling of its hands' reach. Re-verified at claim (recheckMachineMint)
   *      so revoking the minter revokes its outstanding codes.
   *   3. Channels-only scope — no `all`, no mirror shapes in machine grants.
   *   4. Forced maxUses:1 (explicit ≠1 is REJECTED, not coerced) + expiry
   *      clamped to [1, 60] minutes (default 15).
   *   5. Guild allow-list gate; every channel must belong to the named guild.
   * Every attempt — including rejections — audits with actor.kind 'persona'.
   */
  private mintInviteRpc(personaId: string, p: MintInviteParams): MintInviteResult {
    const reject: (code: 'FORBIDDEN' | 'INVALID_PARAMS', message: string) => never = (code, message) => {
      this.audit?.append({
        actor: { id: personaId, name: this.displayName(personaId), kind: 'persona' },
        action: 'invite.mint',
        guildId: typeof p?.guildId === 'string' ? p.guildId : undefined,
        ok: false,
        detail: { via: 'rpc', reason: message },
      });
      throw rpcError(code, message);
    };
    if (!this.invites) reject('FORBIDDEN', 'invites not enabled on this relay');
    if (!(this.config.inviteMinters ?? []).includes(personaId)) {
      reject('FORBIDDEN', 'persona is not an authorized invite minter (PORTAL_INVITE_MINTERS)');
    }
    // Rate limit (token bucket, per minter): a compromised or looping spawner
    // must not drive unbounded store rewrites / persona floods. Consumed per
    // authorized ATTEMPT so validation-storms are throttled too.
    if (!this.takeMintToken(personaId)) {
      reject('FORBIDDEN', 'mint rate limit exceeded — retry shortly');
    }
    // Every param pathology routes through reject() so the audited-attempt
    // guarantee is real (raw throws would escape unaudited as INTERNAL).
    if (!p || typeof p !== 'object') reject('INVALID_PARAMS', 'params object required');
    const scope = p.grant?.scope as Record<string, unknown> | undefined;
    if (!scope || !Array.isArray(scope.channels) || Object.keys(scope).length !== 1) {
      reject('INVALID_PARAMS', 'machine-minted grants are channels-scoped only (scope: {channels})');
    }
    if (!(p.grant.scope.channels as unknown[]).every((c) => typeof c === 'string')) {
      reject('INVALID_PARAMS', 'scope.channels must be channel-id strings');
    }
    const channels = [...new Set(p.grant.scope.channels)];
    if (channels.length === 0 || channels.length > 32) {
      reject('INVALID_PARAMS', 'scope.channels must name 1–32 channels');
    }
    if (!Array.isArray(p.grant?.caps)) reject('INVALID_PARAMS', 'grant.caps must be an array');
    const caps = [...new Set(p.grant.caps)];
    if (caps.length === 0) reject('INVALID_PARAMS', 'grant.caps must be non-empty');
    const unknown = caps.filter((c) => !ALL_CAPS.includes(c));
    if (unknown.length) reject('INVALID_PARAMS', `unknown caps: ${unknown.join(', ')}`);
    if (p.maxUses !== undefined && p.maxUses !== 1) {
      reject('INVALID_PARAMS', 'machine-minted invites are single-use (maxUses must be 1 or omitted)');
    }
    if (p.expiresInMinutes !== undefined && !Number.isFinite(p.expiresInMinutes)) {
      reject('INVALID_PARAMS', 'expiresInMinutes must be a finite number');
    }
    const minutes = Math.min(60, Math.max(1, Math.round(p.expiresInMinutes ?? 15)));
    if (p.label !== undefined && (typeof p.label !== 'string' || p.label.length > 120)) {
      reject('INVALID_PARAMS', 'label must be a string of at most 120 characters');
    }
    // Guild containment.
    if (typeof p.guildId !== 'string' || !p.guildId || !this.bot.isGuildAllowed(p.guildId)) {
      reject('FORBIDDEN', 'guild is not on the relay allow-list');
    }
    for (const cid of channels) {
      if (this.bot.channelForPerms(cid)?.guildId !== p.guildId) {
        reject('INVALID_PARAMS', `channel ${cid} is not in guild ${p.guildId}`);
      }
    }
    // Subset-of-own-effective-rights, per channel.
    for (const cid of channels) {
      const own = new Set(this.capsFor(personaId, cid, p.guildId));
      const excess = caps.filter((c) => !own.has(c));
      if (excess.length) {
        reject('FORBIDDEN', `cannot delegate ${excess.join(', ')} on channel ${cid} — minter does not hold them`);
      }
    }
    // Outstanding-mint cap: a minter may hold at most 20 live unclaimed codes.
    const now = Date.now();
    // Counted by check()'s own expiry and use rules: a code it finds neither
    // expired nor used up.
    const invites = this.invites;
    const outstanding = invites.all().filter((inv) => inv.mintedBy === personaId && invites.check(inv.code, now) === inv).length;
    if (outstanding >= 20) {
      reject('FORBIDDEN', 'too many outstanding unclaimed invites for this minter (max 20)');
    }

    const code = `inv_${randomBytes(18).toString('base64url')}`;
    const expiresAt = new Date(now + minutes * 60_000).toISOString();
    this.invites.mint({
      code,
      label: p.label ?? `machine-minted by ${personaId}`,
      grant: { caps, scope: { channels } },
      guildId: p.guildId,
      maxUses: 1,
      expiresAt,
      mode: 'mint',
      mintedBy: personaId,
    });
    this.audit?.append({
      actor: { id: personaId, name: this.displayName(personaId), kind: 'persona' },
      action: 'invite.mint',
      // Redacted: the code is a live bearer credential claimable by an
      // UNAUTHENTICATED register — the audit stream (panel, shippers,
      // backups) must not enable front-running the claim. A 12-char prefix
      // correlates with invites.json for forensics.
      target: `${code.slice(0, 12)}…`,
      guildId: p.guildId,
      ok: true,
      detail: { via: 'rpc', channels, caps, expiresAt, label: p.label },
    });
    return { code, expiresAt };
  }

  /** Token bucket per minter: burst 5, refill 10/min. In-memory (resets on
   *  restart) — this throttles machine loops, it is not billing-grade. */
  private mintBuckets = new Map<string, { tokens: number; last: number }>();
  private takeMintToken(personaId: string): boolean {
    const now = Date.now();
    const bucket = this.mintBuckets.get(personaId) ?? { tokens: 5, last: now };
    bucket.tokens = Math.min(5, bucket.tokens + ((now - bucket.last) / 60_000) * 10);
    bucket.last = now;
    if (bucket.tokens < 1) {
      this.mintBuckets.set(personaId, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.mintBuckets.set(personaId, bucket);
    return true;
  }

  /**
   * Machine-minted invites (mintedBy) re-verify the subset rule at CLAIM time:
   * the minter must still exist, still be an authorized minter, and still hold
   * every delegated cap on every scoped channel. This is what makes revoking a
   * spawner revoke its outstanding unclaimed codes — the expiry alone would
   * leave a minutes-wide orphaned-delegation window. Returns a rejection
   * reason, or null to proceed.
   */
  private recheckMachineMint(inv: InviteTemplate): string | null {
    if (!inv.mintedBy) return null;
    // Re-validate what will actually be APPLIED, not what we expect to be
    // there: applyInviteGrant short-circuits on roles (and legacy caps) BEFORE
    // it looks at grant, so a hand-edited invite carrying mintedBy + roles
    // would pass a grant-only recheck and then receive roles the subset rule
    // never examined (roles can carry scope:{all}/mirror shapes — exactly
    // what machine mints forbid).
    if (inv.roles?.length || inv.caps?.length) {
      return 'malformed machine mint (roles/blanket caps are not permitted in machine-minted invites)';
    }
    if (!inv.grant || !('channels' in inv.grant.scope)) return 'malformed machine mint';
    if (!this.identity.get(inv.mintedBy)) return 'invite minter no longer exists';
    if (!(this.config.inviteMinters ?? []).includes(inv.mintedBy)) return 'invite minter no longer authorized';
    for (const cid of inv.grant.scope.channels) {
      const own = new Set(this.capsFor(inv.mintedBy, cid, inv.guildId ?? null));
      if (inv.grant.caps.some((c) => !own.has(c))) {
        // Fail-closed covers both real demotion AND an unresolvable channel
        // (evicted cache / archived thread zeroes Discord-gated caps) — name
        // both so the operator checks the right thing.
        return `invite minter's delegated rights could not be re-verified on channel ${cid} (rights changed, or channel not currently resolvable)`;
      }
    }
    return null;
  }

  /**
   * Augment an EXISTING persona with an invite's grant (RFC-005 §5.6). Shared by
   * the `claim_invite` op (actor = the persona) and admin-initiated claim (actor =
   * an admin). Validates the invite + its `mode`, consumes a use, unions roles /
   * merges inline grant, and returns the resulting role set. Throws rpcError on
   * any rejection, before anything is written, and INTERNAL when a write
   * fails after the checks, saying whether the use was recorded (the claim
   * may then be partly applied). Auditing is the caller's responsibility
   * (actor differs).
   */
  private applyInviteAugment(personaId: string, code: string, opts: { byAdmin?: boolean } = {}): { roles: string[]; liftedBans?: string[] } {
    if (!this.invites) throw rpcError('NOT_FOUND', 'invites not enabled');
    if (!this.identity.get(personaId)) throw rpcError('NOT_FOUND', 'no such persona');
    const checked = this.invites.check(code, Date.now());
    if (typeof checked === 'string') throw rpcError('INVALID_PARAMS', `invite ${checked}`);
    // Mode gate FIRST: machine mints are mode:'mint', so a holder of someone
    // else's code gets a flat "not claimable" here instead of learning (via
    // the recheck's distinct messages) whether the minter still exists / is
    // still allowlisted / still holds rights. The recheck below is NOT dead
    // code — it is load-bearing for hand-edited mintedBy + mode:'both' invites.
    // A mode outside the three gets the shape check's reason, since
    // "mint-only" would be false for it.
    if (checked.mode !== 'augment' && checked.mode !== 'both') {
      const mode = inviteModeProblem(checked);
      if (mode) throw rpcError('INVALID_PARAMS', `${mode} — whoever minted it must mint a new one`);
      throw rpcError('FORBIDDEN', 'invite is not claimable (mint-only)');
    }
    // Roles AND grant: an /invite carries roles plus a direct grant on the
    // channel it was run in, and an augment must apply both. Validate ALL of
    // it before changing anything: a rejection must leave the persona as it
    // was and the invite unconsumed — otherwise a rejected claim still grants
    // its roles, and can be repeated past maxUses. The shape comes before the
    // machine-mint recheck, which reads the grant.
    const grantProblem = this.inviteGrantProblem(checked);
    if (grantProblem) throw rpcError('INVALID_PARAMS', grantProblem);
    const staleMint = this.recheckMachineMint(checked);
    if (staleMint) throw rpcError('FORBIDDEN', staleMint);
    const grant = checked.grant ?? (checked.caps?.length ? { caps: checked.caps, scope: { all: true } as Scope } : undefined);
    // A persona banned from a guild (/ban) can't give itself access there
    // again by claiming an invite — only an admin can. An admin-initiated
    // claim is that admin's decision, and lifts the ban in each guild where
    // the invite actually grants something (a role with no capabilities
    // grants nothing, so it doesn't).
    const touched = new Set<string>();
    const grantsIn = new Set<string>();
    if (grant && checked.guildId) touched.add(checked.guildId), grantsIn.add(checked.guildId);
    for (const r of checked.roles ?? []) {
      const role = this.permissions.getRole(r);
      if (!role?.guildId) continue;
      touched.add(role.guildId);
      if (roleGrantsAccess(role)) grantsIn.add(role.guildId);
    }
    const banned = [...touched].filter((g) => this.permissions.isBanned(personaId, g));
    if (banned.length && !opts.byAdmin) {
      throw rpcError('FORBIDDEN', 'this persona was banned from that server; only an admin there can give it access again');
    }
    // The use is recorded before anything is written, as in enroll: a claim
    // that stops partway on a failed write costs the claimant the use rather
    // than leaving the code claimable again. A write that throws from here on
    // is answered as INTERNAL, saying whether the use was recorded, since the
    // store's own error says neither that nor what the persona now holds; the
    // relay's log keeps that error.
    let used = false;
    try {
      this.invites.consume(code);
      used = true;
      let mirrorRole: string | null = null;
      if (grant && isMirrorScope(grant.scope)) {
        // Same live-role materialization as enroll; a silent snapshot here is
        // strictly worse because an augmented persona has no reason to suspect
        // its shiny new scope is already fossilizing.
        mirrorRole = this.materializeMirrorGrant(checked.guildId, grant.scope, grant.caps);
        // A guard: it can't fire after the checks, since its two null cases
        // (no guild, a colliding role) are refused by inviteGrantProblem first.
        if (!mirrorRole) throw rpcError('INVALID_PARAMS', 'invite mirror grant is malformed');
      }
      const liftedBans = banned.filter((g) => grantsIn.has(g) && this.permissions.liftBan(personaId, g));
      if (checked.roles?.length) {
        this.permissions.addPersonaRoles(personaId, checked.roles);
      }
      if (mirrorRole) {
        this.permissions.addPersonaRoles(personaId, [mirrorRole]);
      } else if (grant) {
        const add = this.scopeToPolicy(checked.guildId, grant.scope, grant.caps);
        this.permissions.setPersonaPolicy(personaId, this.mergePolicy(this.permissions.basePolicy(personaId), add));
      }
      return { roles: this.permissions.getRoleNames(personaId), ...(liftedBans.length ? { liftedBans } : {}) };
    } catch (e) {
      console.error(
        `[portal-relay] claim of ${checked.label ?? 'an invite'} for persona "${personaId}" failed ${used ? 'after' : 'while'} recording its use:`,
        (e as Error).message,
      );
      throw rpcError(
        'INTERNAL',
        used
          ? "the claim stopped after the invite's use was recorded, so the use stays spent and the claim may be partly applied (its roles, its grant or a lifted ban); whoever runs the relay can check the persona's access"
          : "the relay couldn't save the invite's use, so the claim stopped before writing anything else; trying again with the same invite is safe once the relay can save, and whoever runs the relay can see why in its log",
      );
    }
  }

  /**
   * Union two policies for augment-merge: the result grants at least what
   * `base` granted EVERYWHERE, plus what `add` grants. Resolution is
   * channel override ?? guild default ?? persona default, so a new override
   * or guild default starts from what that place resolved to before (never
   * from empty, which would narrow it), and a guild default `add` brings also
   * reaches existing non-empty channel overrides in that guild ("every
   * channel of G" — an explicit [] channel deny is left as it is). A guild
   * default is only written when `add` brings one: an undefined guild default
   * stays transparent.
   */
  private mergePolicy(base: PersonaPolicy, add: PersonaPolicy): PersonaPolicy {
    const union = (...lists: Array<Capability[] | undefined>): Capability[] => [...new Set(lists.flatMap((l) => l ?? []))];
    const out: PersonaPolicy = { default: union(base.default, add.default) };
    const guilds: Record<string, { default?: Capability[]; channels?: Record<string, Capability[]> }> = {
      ...(base.guilds ?? {}),
    };
    for (const [gid, gp] of Object.entries(add.guilds ?? {})) {
      const cur = guilds[gid] ?? {};
      const guildBase = cur.default ?? base.default; // what G resolves to today
      const addDefault = gp.default ?? [];
      const channels = { ...(cur.channels ?? {}) };
      if (addDefault.length) {
        for (const [cid, caps] of Object.entries(channels)) {
          if (caps.length) channels[cid] = union(caps, addDefault);
        }
      }
      for (const [cid, caps] of Object.entries(gp.channels ?? {})) {
        channels[cid] = union(channels[cid] ?? union(guildBase, addDefault), caps);
      }
      const next: { default?: Capability[]; channels?: Record<string, Capability[]> } = {};
      if (addDefault.length) next.default = union(guildBase, addDefault);
      else if (cur.default !== undefined) next.default = cur.default;
      if (Object.keys(channels).length) next.channels = channels;
      guilds[gid] = next;
    }
    if (Object.keys(guilds).length) out.guilds = guilds;
    return out;
  }

  /** Mint a fresh token for a persona, store it hashed, return the plaintext.
   *  Sessions stay up (self-rotation is zero-downtime, RFC-005 §5.9). */
  private rotatePersonaToken(personaId: string): string {
    const cur = this.identity.get(personaId);
    if (!cur) throw rpcError('NOT_FOUND', 'no such persona');
    const token = generateToken();
    this.identity.upsert({ ...cur, token: hashToken(token) });
    return token;
  }

  /** Invalidate a persona's token (rotate to an undisclosed secret) and drop its
   *  live sessions — admin force-revoke for a compromised/rogue agent (§5.9). */
  private revokePersonaToken(personaId: string): void {
    const cur = this.identity.get(personaId);
    if (!cur) throw rpcError('NOT_FOUND', 'no such persona');
    this.identity.upsert({ ...cur, token: hashToken(generateToken()) });
    this.gateway.closePersona(personaId);
    // Resume authenticates by key, not token, so a kept key would let the
    // revoked holder back in. Drop the keys and stream, as identity removal does.
    this.gateway.dropStream(personaId);
  }

  /** Slug a display name + short random suffix into a unique persona id. */
  private mintPersonaId(seed: string): string {
    const base = seed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'agent';
    for (let i = 0; i < 8; i++) {
      const id = `${base}-${randomBytes(3).toString('hex')}`;
      if (!this.identity.get(id)) return id;
    }
    return `${base}-${randomBytes(8).toString('hex')}`;
  }

  async buildReady(session: Session): Promise<ReadyData> {
    const cfg = this.identity.get(session.personaId)!;
    // Pre-bind a role in each guild the persona can actually act in, so it's
    // addressable immediately. Skip guilds where it has no rights — no point
    // minting (and leaking) a Discord addressing role there.
    //
    // ORDER MATTERS: these binds await real Discord calls, and the session is
    // already registered — a rights change landing mid-await dispatches into
    // this session/stream AND updates the deliveredCaps baseline. The
    // channel/caps snapshot below is therefore taken AFTER all awaits, in one
    // synchronous block with seqOf, so ready can never carry state older than
    // an already-dispatched event (which hydrate would clobber back in while
    // the baseline suppresses every future repush of the true value).
    const roleByGuild: Record<string, string> = {};
    for (const g of this.bot.listGuilds()) {
      if (!this.personaCanAccessGuild(cfg.id, g.id)) continue;
      try {
        roleByGuild[g.id] = await this.roles.bind(g.id, cfg.id, cfg.displayName);
      } catch (err) {
        console.error(`[portal-relay] role bind failed (${g.id}/${cfg.id}):`, (err as Error).message);
      }
    }
    // ── Synchronous from here to return: snapshot, baseline, seq. ──
    const current = this.identity.get(session.personaId) ?? cfg; // may have changed mid-await
    // The directory is capability-filtered (issue #27): nothing is served that
    // was not granted. Guilds the persona holds no rights in are omitted, and
    // so is every channel it has no capability in — a scoped invite must not
    // hand out the names of a guild's private channels. The dedup baseline
    // still covers every channel (a hidden one is "delivered as hidden"), so
    // a later grant materializes it via pushChannel rather than a bare
    // capabilities_update the client could not apply.
    const guilds = this.bot.listGuilds().filter((g) => this.guildVisible(session.personaId, g.id));
    this.deliveredGuilds.set(session.personaId, new Set(guilds.map((g) => g.id)));
    const channels: PortalChannel[] = [];
    for (const g of this.bot.listGuilds()) {
      for (const meta of this.bot.listChannelMetas(g.id)) {
        const channel = this.toPortalChannel(meta, session.personaId);
        // Baseline for the caps-dedup filter: ready IS a delivery.
        this.rememberCaps(session.personaId, channel.id, channel.capabilities);
        if (channel.capabilities.length) channels.push(channel);
      }
    }
    return {
      sessionId: session.id,
      persona: this.identity.toPersona(current, roleByGuild),
      guilds: guilds.map((g) => ({ id: g.id, native: g.id, name: g.name, memberCount: g.memberCount })),
      channels,
      seq: this.gateway.seqOf(session.personaId),
    };
  }

  async handleRpc(session: Session, req: RpcRequest): Promise<void> {
    try {
      const result = await this.dispatchRpc(session, req.method, req.params);
      session.send({ op: 'rpc_result', d: { id: req.id, ok: true, result } as RpcResponse });
    } catch (err) {
      const e = err as Error & { code?: string };
      const code = (e.code as never) ?? 'INTERNAL';
      session.send({
        op: 'rpc_result',
        d: { id: req.id, ok: false, error: { code, message: e.message } },
      });
    }
  }

  // ── RPC dispatch ──

  private async dispatchRpc(
    session: Session,
    method: RpcMethod,
    params: unknown,
  ): Promise<unknown> {
    const personaId = session.personaId;
    switch (method) {
      case 'send_message': {
        const p = params as RpcParams<'send_message'>;
        return this.sendMessage(personaId, p);
      }
      case 'edit_message': {
        const p = params as RpcParams<'edit_message'>;
        const ref = await this.resolveRef(p.messageId);
        if (!ref) throw unknownMessage(p.messageId, 'nothing was edited');
        if (ref.personaId !== personaId) {
          throw rpcError(
            'FORBIDDEN',
            ref.personaId
              ? `Nothing was edited: message ${JSON.stringify(p.messageId)} was posted by someone else, ` +
                'and edit_message changes only your own messages.'
              : `Nothing was edited: the relay can't tell who posted message ${JSON.stringify(p.messageId)}, ` +
                "and edit_message changes only messages it knows are yours, so calling again won't help. " +
                'send_message posts a new message if the text must change.',
          );
        }
        if (!ref.webhookId) {
          throw rpcError(
            'NOT_FOUND',
            `Nothing was edited: the relay has no record of how message ${JSON.stringify(p.messageId)} was posted, ` +
              "so it can't change it, and calling again won't help. send_message posts a new message if the text must change.",
          );
        }
        this.requireCap(personaId, ref.channelId, 'EDIT_OWN');
        await this.webhooks.ensureLoaded(ref.channelId); // adopt webhooks post-restart
        try {
          await this.webhooks.edit(ref.webhookId, ref.discordMsgId, p.content, ref.threadId);
        } finally {
          this.history.invalidate(ref.threadId ?? ref.channelId);
        }
        return {};
      }
      case 'delete_message': {
        const p = params as RpcParams<'delete_message'>;
        const ref = await this.resolveRef(p.messageId);
        if (!ref) throw unknownMessage(p.messageId, 'nothing was deleted');
        if (ref.personaId === personaId && ref.webhookId) {
          // Own webhook message → delete via the webhook.
          this.requireCap(personaId, ref.channelId, 'DELETE_OWN');
          await this.webhooks.ensureLoaded(ref.channelId);
          await this.webhooks.delete(ref.webhookId, ref.discordMsgId, ref.threadId);
        } else {
          // Someone else's message → moderation delete (bot-level), gated by the
          // MANAGE_MESSAGES capability (and the bot's Discord Manage Messages perm).
          this.requireCap(personaId, ref.channelId, 'MANAGE_MESSAGES');
          await this.bot.deleteAnyMessage(ref.threadId ?? ref.channelId, ref.discordMsgId);
        }
        return {};
      }
      case 'react': {
        const p = params as RpcParams<'react'>;
        return this.react(personaId, p.messageId, p.emoji, p.visible, p.native ?? false);
      }
      case 'unreact': {
        const p = params as RpcParams<'unreact'>;
        const ref = await this.resolveRef(p.messageId);
        if (!ref) throw unknownMessage(p.messageId, 'no reaction was removed');
        // Same gate as react (issue #27): with native=true this strips the
        // shared bot's reaction — i.e. another persona's visible reaction —
        // from any message the caller can name, viewable or not.
        this.requireCap(personaId, ref.channelId, 'ADD_REACTIONS');
        this.gateway.dispatch(personaId, {
          type: 'reaction_remove',
          channelId: ref.channelId,
          threadId: ref.threadId,
          messageId: ref.relayId,
          emoji: p.emoji,
          actor: { kind: 'persona', id: personaId, name: this.displayName(personaId) },
        });
        // Optionally drop the shared bot's native reaction (best-effort — the
        // structured pseudo-remove above is authoritative for agents/UI).
        if (p.native) {
          try {
            await this.bot.removeReaction(ref.threadId ?? ref.channelId, ref.discordMsgId, p.emoji);
          } catch (err) {
            console.error('[portal-relay] native unreact failed:', (err as Error).message);
          }
        }
        return {};
      }
      case 'fetch_history': {
        const p = params as RpcParams<'fetch_history'>;
        const target = await this.resolveContainer(p.channelId, p.threadId);
        if (!target) throw containerNotFound(p.channelId, p.threadId);
        this.requireCap(personaId, target.parentChannelId, 'READ_HISTORY');
        const before = this.cursorToSnowflake(p.before);
        const after = this.cursorToSnowflake(p.after);
        const limit = p.limit ?? 50;
        // The forward walk (portal#98) is served only when asked for AND
        // applicable; the echo below tells the caller which contract the
        // messages follow, so a consumer that needs forward pagination can
        // detect an older relay by its absence.
        const forward = p.direction === 'forward' && !!after && !before;
        // The cache key is the actual container being read — a thread and its
        // parent are distinct pages (live invalidation already keys this way:
        // convert() reports a thread message's channelId as the thread id).
        const container = target.threadId ?? target.parentChannelId;
        const raw = await this.history.read({ channelId: container, limit, before, after, forward }, () =>
          this.bot.fetchHistory(container, limit, before, after, forward),
        );
        const messages = raw.map((m) => this.buildPortalMessage(m).message);
        return { messages, ...(forward ? { forward: true as const } : {}) };
      }
      // Directory reads are capability-filtered like ready (issue #27): guilds
      // the persona has rights in, channels it holds a capability in. Guild-
      // level reads (members, roles, mentions, emoji) FORBID like any other
      // ungranted RPC rather than answering for any persona that can log in.
      case 'list_guilds':
        return {
          guilds: this.bot.listGuilds()
            .filter((g) => this.guildVisible(personaId, g.id))
            .map((g) => ({ ...g, native: g.id })),
        };
      case 'list_channels': {
        const p = params as RpcParams<'list_channels'>;
        this.requireGuild(personaId, p.guildId);
        const channels = this.bot
          .listChannelMetas(p.guildId)
          .map((meta) => this.toPortalChannel(meta, personaId))
          .filter((c) => c.capabilities.length > 0);
        return { channels };
      }
      case 'create_thread': {
        const p = params as RpcParams<'create_thread'>;
        this.requireCap(personaId, p.channelId, 'CREATE_THREADS');
        const meta = await this.bot.createThread(p.channelId, p.name);
        return { channel: this.toPortalChannel(meta, personaId) };
      }
      case 'create_text_channel': {
        const p = params as RpcParams<'create_text_channel'>;
        const meta = await this.createTextChannel(personaId, p);
        return { channel: this.toPortalChannel(meta, personaId) };
      }
      case 'delete_channel': {
        const p = params as RpcParams<'delete_channel'>;
        this.requireCap(personaId, p.channelId, 'MANAGE_CHANNELS');
        await this.bot.deleteChannel(p.channelId);
        return {};
      }
      case 'subscribe_channel': {
        const p = params as RpcParams<'subscribe_channel'>;
        // Gate subscription on the same VIEW_CHANNEL capability every other
        // channel RPC enforces. Without this a persona could subscribe to a
        // channel it cannot view and receive its live dispatch — an info leak.
        this.requireCap(personaId, p.channelId, 'VIEW_CHANNEL');
        session.subscriptions.add(p.channelId);
        return {};
      }
      case 'unsubscribe_channel': {
        const p = params as RpcParams<'unsubscribe_channel'>;
        session.subscriptions.delete(p.channelId);
        return {};
      }
      case 'voice_join': {
        const p = params as RpcParams<'voice_join'>;
        if (!this.voice) throw voiceNotSetUp();
        // An id the bot can't see isn't a missing capability: say so first.
        if (!this.bot.channelForPerms(p.channelId)) throw containerNotFound(p.channelId);
        this.requireCap(personaId, p.channelId, 'VOICE_LISTEN');
        // Joining implies wanting the transcripts: auto-subscribe this session,
        // same as it could do explicitly (capability already checked above —
        // VOICE_LISTEN requires Connect, which subsumes the viewing intent;
        // VIEW_CHANNEL is still re-checked per-delivery). Subscribe BEFORE the
        // join so the joiner receives the `voice_status` the join emits.
        const wasSubscribed = session.subscriptions.has(p.channelId);
        session.subscriptions.add(p.channelId);
        try {
          await this.voice.join(p.channelId);
        } catch (e) {
          if (!wasSubscribed) session.subscriptions.delete(p.channelId);
          if (e instanceof VoiceJoinError) throw rpcError(e.code, e.message);
          console.error(`[portal-relay] voice_join ${p.channelId} failed: ${(e as Error).message}`);
          throw rpcError(
            'DISCORD_ERROR',
            `voice_join failed, so you aren't listening in channel ${JSON.stringify(p.channelId)}. ` +
              'Calling it again may work; if it keeps failing, ask whoever runs this host.',
          );
        }
        return { listening: true };
      }
      case 'voice_leave': {
        const p = params as RpcParams<'voice_leave'>;
        if (!this.voice) throw voiceNotSetUp();
        if (!this.bot.channelForPerms(p.channelId)) throw containerNotFound(p.channelId);
        this.requireCap(personaId, p.channelId, 'VOICE_LISTEN');
        this.voice.leave(p.channelId);
        return {};
      }
      case 'voice_speak': {
        const p = params as RpcParams<'voice_speak'>;
        if (!this.speaker) {
          throw rpcError(
            'UNAVAILABLE',
            "Speaking isn't set up on this Portal relay, so nothing was said, and calling again won't change that. " +
              'If you need voice output, ask whoever runs this host.',
          );
        }
        if (!this.bot.channelForPerms(p.channelId)) throw containerNotFound(p.channelId);
        this.requireCap(personaId, p.channelId, 'VOICE_SPEAK');
        const text = (p.text ?? '').trim();
        if (!text) throw rpcError('INVALID_PARAMS', 'Nothing was spoken: text is empty. Pass the words to say in text.');
        if (text.length > MAX_SPEAK_CHARS) {
          throw rpcError(
            'INVALID_PARAMS',
            `Nothing was spoken: text is ${text.length} characters, over the ${MAX_SPEAK_CHARS}-character limit ` +
              'for one voice_speak call. Split it into several calls, one conversational turn each.',
          );
        }
        const clientId = p.requestId ?? `spk${Date.now().toString(36)}-${this.speakSeq++}`;
        const persona = this.identity.get(personaId);
        try {
          this.speaker.speak({
            personaId,
            speakerName: persona?.displayName ?? personaId,
            channelId: p.channelId,
            text,
            requestId: `${personaId}/${clientId}`,
            // The participant a grant is validated for is ALWAYS the calling
            // persona — identity comes from the session, never from the wire.
            grant: p.grant ? { ...p.grant, participantId: personaId } : null,
            at: Date.now(),
          });
        } catch (e) {
          if (e instanceof VoiceSpeakError) {
            throw rpcError(e.code === 'NOT_JOINED' ? 'CONFLICT' : 'NOT_FOUND', e.message);
          }
          console.error(`[portal-relay] voice_speak ${p.channelId} failed: ${(e as Error).message}`);
          throw rpcError(
            'INTERNAL',
            `voice_speak failed, so nothing was said in channel ${JSON.stringify(p.channelId)}. ` +
              'If it keeps failing, ask whoever runs this host.',
          );
        }
        return { requestId: clientId };
      }
      case 'list_subscriptions':
        return { channelIds: [...session.subscriptions] };
      case 'list_members': {
        const p = params as RpcParams<'list_members'>;
        this.requireGuild(personaId, p.guildId);
        // Bounded: an unbounded limit returned the whole roster in one call.
        const limit = Math.min(Math.max(1, Math.floor(Number(p.limit) || 100)), MAX_MEMBERS_PAGE);
        return {
          members: this.bot.listMembers(p.guildId, p.query, limit),
          membersAvailable: this.bot.membersComplete(p.guildId),
        };
      }
      case 'resolve_mentions': {
        const p = params as RpcParams<'resolve_mentions'>;
        this.requireGuild(personaId, p.guildId);
        return { resolved: this.bot.resolveHandles(p.guildId, p.handles) };
      }
      case 'list_roles': {
        const p = params as RpcParams<'list_roles'>;
        this.requireGuild(personaId, p.guildId);
        return { roles: this.bot.listRoles(p.guildId, this.config.rolePool.prefix) };
      }
      case 'list_emojis': {
        const p = params as RpcParams<'list_emojis'>;
        if (p.guildId) this.requireGuild(personaId, p.guildId);
        // Omitted guildId spans every allowed guild — keep only the ones the
        // persona has rights in.
        const raw = (await this.bot.listEmojis(p.guildId))
          .filter((e) => this.guildVisible(personaId, e.guildId));
        const emojis = raw.map((e) => ({
          id: e.id,
          name: e.name,
          animated: e.animated,
          guildId: e.guildId,
          guildName: e.guildName,
          token: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`,
          reactionArg: `:${e.name}:`,
        }));
        return { emojis };
      }
      case 'list_pins': {
        const p = params as RpcParams<'list_pins'>;
        this.requireCap(personaId, p.channelId, 'READ_HISTORY');
        const raw = await this.bot.listPins(p.channelId);
        return { messages: raw.map((m) => this.buildPortalMessage(m).message) };
      }
      case 'set_typing': {
        const p = params as RpcParams<'set_typing'>;
        // Typing is the shared bot's indicator, fired wherever the caller can
        // name — gate it exactly like send_message (issue #27).
        const target = await this.resolveContainer(p.channelId, p.threadId);
        if (!target) throw containerNotFound(p.channelId, p.threadId);
        this.requireCap(
          personaId,
          target.parentChannelId,
          target.threadId ? 'SEND_IN_THREADS' : 'SEND_MESSAGES',
        );
        await this.bot.sendTyping(target.threadId ?? target.parentChannelId);
        return {};
      }
      // Read-state reads re-check VIEW_CHANNEL at read time: the store is
      // durable, so a ping/tally recorded while the persona could view a channel
      // must not keep being served after that right was revoked (issue #27).
      case 'get_pending_pings':
        return {
          pings: this.readState.pendingPings(personaId)
            .filter((ping) => this.personaCanViewChannel(personaId, ping.message.channelId, ping.message.guildId)),
        };
      case 'list_unread':
        return {
          channels: this.readState.unread(personaId)
            .filter((c) => this.personaCanViewChannelId(personaId, c.channelId)),
        };
      case 'mark_read': {
        const p = params as RpcParams<'mark_read'>;
        this.readState.markRead(personaId, p.channelId, p.uptoCreatedAt, {
          ...(typeof p.count === 'number' ? { count: p.count } : {}),
          ...(typeof p.since === 'string' ? { since: p.since } : {}),
          ...(p.keepPings === true ? { keepPings: true } : {}),
        });
        return {};
      }
      case 'channel_missed': {
        const p = params as RpcParams<'channel_missed'>;
        this.requireCap(personaId, p.channelId, 'VIEW_CHANNEL');
        return this.readState.missed(personaId, p.channelId);
      }
      case 'mint_invite': {
        const p = params as RpcParams<'mint_invite'>;
        return this.mintInviteRpc(personaId, p);
      }
      case 'claim_invite': {
        const p = params as RpcParams<'claim_invite'>;
        // The record keeps the code's prefix only, and the invite's guild, if
        // it has one, so that guild's audit view shows it.
        const guildId = this.invites?.get(p.code)?.guildId;
        let result: ReturnType<Relay['applyInviteAugment']>;
        try {
          result = this.applyInviteAugment(personaId, p.code);
        } catch (e) {
          // A refusal changes nothing and isn't audited. A claim that failed
          // on a write is, with its message, which says whether the use was
          // recorded (and the claim may be partly applied) or not (and it
          // stopped before writing anything else).
          if ((e as { code?: string }).code === 'INTERNAL') {
            this.audit?.append({
              actor: { id: personaId, name: this.displayName(personaId), kind: 'persona' },
              action: 'claim_invite',
              target: auditCode(p.code),
              ...(guildId ? { guildId } : {}),
              ok: false,
              detail: { error: (e as Error).message },
            });
          }
          throw e;
        }
        this.audit?.append({
          actor: { id: personaId, name: this.displayName(personaId), kind: 'persona' },
          action: 'claim_invite',
          target: auditCode(p.code),
          ...(guildId ? { guildId } : {}),
          ok: true,
          after: { roles: result.roles },
        });
        return result;
      }
      case 'rotate_token': {
        const token = this.rotatePersonaToken(personaId);
        this.audit?.append({
          actor: { id: personaId, name: this.displayName(personaId), kind: 'persona' },
          action: 'rotate_token',
          target: personaId,
          ok: true,
        });
        return { token };
      }
      default:
        throw rpcError('INVALID_PARAMS', `unknown method ${String(method)}`);
    }
  }

  /** Resolve the protocol's two thread address forms into one container:
   *  `{channelId}` alone (a channel or a bare thread id), or
   *  `{channelId, threadId}` with the thread under that channel. A threadId
   *  that is not actually a thread under channelId resolves to null rather
   *  than falling through to the parent — that silent fall-through is how
   *  thread targeting broke unnoticed: sends landed in the parent channel
   *  and deliveries honestly carried no threadId (portal#17). */
  private async resolveContainer(
    channelId: string,
    threadId?: string,
  ): Promise<{ parentChannelId: string; threadId?: string } | null> {
    if (!threadId) return this.bot.resolveTarget(channelId);
    const meta = await this.bot.getChannelMeta(threadId);
    if (!meta?.isThread || meta.parentId !== channelId) return null;
    return { parentChannelId: channelId, threadId };
  }

  private async sendMessage(
    personaId: string,
    p: RpcParams<'send_message'>,
  ): Promise<SendMessageResult> {
    const cfg = this.identity.get(personaId)!;
    const target = await this.resolveContainer(p.channelId, p.threadId);
    if (!target) throw containerNotFound(p.channelId, p.threadId);
    // Capabilities live on the parent channel; a thread never carries its own
    // grant rows, so checking the raw passed id (which may BE a thread id)
    // refuses personas whose parent-channel rights are complete.
    this.requireCap(
      personaId,
      target.parentChannelId,
      target.threadId ? 'SEND_IN_THREADS' : 'SEND_MESSAGES',
    );

    const meta = await this.bot.getChannelMeta(target.parentChannelId);
    const guildId = meta?.guildId ?? null;

    let content = p.content ?? '';
    content = this.bot.resolveOutgoingMentions(guildId, content);

    // Resolve persona @-addressing into bound role mentions.
    if (p.mentionPersonaIds?.length && guildId) {
      const tags: string[] = [];
      for (const pid of p.mentionPersonaIds) {
        const target2 = this.identity.get(pid);
        if (!target2) continue;
        // Don't mint an addressing role for a persona with no rights in this guild.
        if (!this.personaCanAccessGuild(pid, guildId)) continue;
        const roleId = await this.roles.bind(guildId, pid, target2.displayName);
        tags.push(`<@&${roleId}>`);
      }
      if (tags.length) content = `${tags.join(' ')} ${content}`.trim();
    }

    // Reply degrades to a quoted jump-link (webhooks can't carry native replies).
    // Suppressible via PORTAL_REPLY_LINK=false.
    if (p.replyToId && this.config.replyLink) {
      const ref = await this.resolveRef(p.replyToId);
      if (ref && ref.guildId) {
        const link = `https://discord.com/channels/${ref.guildId}/${ref.threadId ?? ref.channelId}/${ref.discordMsgId}`;
        content = `> ↪ ${link}\n${content}`;
      }
    }

    const { messageId, webhookId } = await this.webhooks.send(target.parentChannelId, personaId, {
      threadId: target.threadId,
      username: cfg.displayName,
      avatarURL: this.identity.avatarUrl(cfg),
      content,
      files: p.files,
    });

    const ref = this.store.record({
      channelId: target.parentChannelId,
      threadId: target.threadId,
      guildId,
      discordMsgId: messageId,
      personaId,
      webhookId,
    });
    const pingCleared =
      p.replyToId !== undefined &&
      this.readState.clearPing(personaId, p.replyToId, target.threadId ?? target.parentChannelId);
    return pingCleared ? { messageId: ref.relayId, pingCleared } : { messageId: ref.relayId };
  }

  private async react(
    personaId: string,
    relayMsgId: string,
    emoji: string,
    visible: boolean,
    native: boolean,
  ): Promise<Record<string, never>> {
    const ref = await this.resolveRef(relayMsgId);
    if (!ref) throw unknownMessage(relayMsgId, 'no reaction was added');
    this.requireCap(personaId, ref.channelId, 'ADD_REACTIONS');
    // Structured pseudo-reaction for agents / a real UI.
    this.gateway.dispatch(personaId, {
      type: 'reaction_add',
      channelId: ref.channelId,
      threadId: ref.threadId,
      messageId: ref.relayId,
      reaction: {
        emoji,
        count: 1,
        kind: 'pseudo',
        by: [{ kind: 'persona', id: personaId, name: this.displayName(personaId) }],
      },
    });
    // Optionally add a real Discord reaction (attributed to the shared bot).
    // Best-effort: the structured pseudo-reaction above is authoritative for
    // agents/UI, so a Discord failure here must not drop it.
    if (native) {
      try {
        await this.bot.addReaction(ref.threadId ?? ref.channelId, ref.discordMsgId, emoji);
      } catch (err) {
        console.error('[portal-relay] native react failed:', (err as Error).message);
      }
    }
    // Optionally make it visible to humans in Discord.
    if (visible) {
      const cfg = this.identity.get(personaId)!;
      const { messageId, webhookId } = await this.webhooks.send(ref.channelId, personaId, {
        threadId: ref.threadId,
        username: cfg.displayName,
        avatarURL: this.identity.avatarUrl(cfg),
        content: `↳ ${emoji}`,
      });
      this.store.record({
        channelId: ref.channelId,
        threadId: ref.threadId,
        guildId: ref.guildId,
        discordMsgId: messageId,
        personaId,
        webhookId,
      });
    }
    return {};
  }

  // ── Inbound Discord → PortalEvents ──

  private onDiscordMessage(inc: IncomingMessage): void {
    if (process.env.PORTAL_DEBUG) {
      console.error('[relay] inbound', JSON.stringify({
        channelId: inc.channelId, parent: inc.parentChannelId, guildId: inc.guildId,
        webhookId: inc.webhookId, own: inc.webhookId ? this.bot.ownsWebhook(inc.webhookId) : false,
        roles: inc.mentionRoleIds, content: inc.content.slice(0, 40),
        active: this.gateway.activePersonas(),
      }));
    }
    this.history.invalidate(inc.channelId); // new message changes the latest page
    const { message, authorPersonaId } = this.buildPortalMessage(inc);
    this.deliverMessage('message_create', message, authorPersonaId);
  }

  /** Inbound (human/bot) edit → message_update to interested personas. */
  private onDiscordEdit(inc: IncomingMessage): void {
    this.history.invalidate(inc.channelId);
    const { message, authorPersonaId } = this.buildPortalMessage(inc);
    this.deliverMessage('message_update', message, authorPersonaId);
  }

  /** Shared per-persona delivery + addressing for create/update. */
  private deliverMessage(
    type: 'message_create' | 'message_update',
    message: PortalMessage,
    authorPersonaId?: string,
  ): void {
    // Durable, server-authoritative accumulation for EVERY persona (online or
    // not) — the substrate for offline catch-up. Only on create, so edits don't
    // double-count.
    if (type === 'message_create') this.accumulateReadState(message, authorPersonaId);

    // Live dispatch: connected sessions only, addressed OR live-subscribed.
    for (const personaId of this.gateway.activePersonas()) {
      if (authorPersonaId && personaId === authorPersonaId) continue; // not your own message
      // VIEW_CHANNEL gates EVERY delivery, addressed or ambient (issue #27).
      // Addressed used to bypass it — but pooled addressing roles are
      // mentionable guild-wide, so anyone who can post in ANY channel could
      // push a full message (live, and as an agent-waking ping) into a persona
      // deliberately scoped to a walled-garden channel it cannot see, read the
      // context of, or reply in. A mention from a channel the persona cannot
      // view is dropped, not delivered. Also covers a subscription that
      // outlived the persona's access (role revoked after subscribe), and a
      // `reply` reason after a rights revocation.
      if (!this.personaCanViewChannel(personaId, message.channelId, message.guildId)) continue;
      const reasons = this.reasonsFor(message, personaId);
      const addressedToMe = reasons.length > 0;
      const subscribed = this.gateway.personaSubscribed(personaId, message.channelId);
      if (!addressedToMe && !subscribed) continue;
      if (subscribed && !addressedToMe) reasons.push('subscription');
      this.gateway.dispatch(personaId, { type, message, addressedToMe, reasons });
    }
  }

  /**
   * Voice transcript delivery. Same subscription + VIEW_CHANNEL gate as
   * deliverMessage's ambient branch, but no addressing (speech mentions nobody
   * structurally) and no read-state accumulation — voice is live perception,
   * not unread inventory. Partials ride the ephemeral path (unsequenced,
   * unreplayed); finals are sequenced.
   */
  private deliverTranscript(t: VoiceTranscript): void {
    const event = {
      type: 'voice_transcript' as const,
      channelId: t.channelId,
      guildId: t.guildId,
      utteranceId: t.utteranceId,
      speaker: {
        kind: 'user' as const,
        userId: t.userId,
        username: t.username,
        displayName: t.displayName,
        bot: t.bot,
      },
      text: t.text,
      partial: t.partial,
      startedAt: t.startedAt,
      at: Date.now(),
    };
    for (const personaId of this.gateway.activePersonas()) {
      if (!this.gateway.personaSubscribed(personaId, t.channelId)) continue;
      if (!this.personaCanViewChannel(personaId, t.channelId, t.guildId)) continue;
      if (t.partial) this.gateway.dispatchEphemeral(personaId, event);
      else this.gateway.dispatch(personaId, event);
    }
  }

  /** Why a message is addressed to a persona: role mention and/or reply. */
  private reasonsFor(message: PortalMessage, personaId: string): AddressReason[] {
    const reasons: AddressReason[] = [];
    if (message.mentions.personas.includes(personaId)) reasons.push('role_mention');
    if (message.replyToId) {
      const ref = this.store.getByRelayId(message.replyToId);
      if (ref?.personaId === personaId) reasons.push('reply');
    }
    return reasons;
  }

  /**
   * Fold a new message into every persona's durable read-state — only for
   * personas that can actually view the channel, addressed or not (so an
   * offline persona's unread reflects all channels it can read — the "all
   * personas, all channels" policy — without leaking channels it can't see).
   * Addressed messages are recorded regardless of subscription, but never
   * across the view gate: a pending ping from a channel the persona cannot
   * view would be the same injection path deliverMessage closes (issue #27).
   */
  private accumulateReadState(message: PortalMessage, authorPersonaId?: string): void {
    for (const cfg of this.identity.all()) {
      const personaId = cfg.id;
      if (authorPersonaId && personaId === authorPersonaId) continue;
      if (!this.personaCanViewChannel(personaId, message.channelId, message.guildId)) continue;
      const reasons = this.reasonsFor(message, personaId);
      this.readState.record(personaId, message, reasons.length > 0, reasons);
    }
  }

  /** Whether a persona can see a channel (gates ambient accumulation). Cheap
   *  guild pre-filter first, then the VIEW_CHANNEL capability. */
  private personaCanViewChannel(
    personaId: string,
    channelId: string,
    guildId: string | null,
  ): boolean {
    if (!guildId) return false;
    if (!this.personaCanAccessGuild(personaId, guildId)) return false;
    return this.capsFor(personaId, channelId, guildId).includes('VIEW_CHANNEL');
  }

  /** Same view-gate as personaCanViewChannel, but derives the guild from the
   *  channel (for subscription-driven dispatch paths that only hold a channelId,
   *  e.g. reactions/pins/deletes). Mirrors how requireCap resolves the guild. */
  private personaCanViewChannelId(personaId: string, channelId: string): boolean {
    const guildId = this.bot.channelForPerms(channelId)?.guildId ?? null;
    return this.personaCanViewChannel(personaId, channelId, guildId);
  }

  /** Native (human) reaction add/remove → dispatch to channel subscribers + the
   *  reacted message's author persona. */
  private onReactionEvent(kind: 'add' | 'remove', r: import('./discord-bot.js').IncomingReaction): void {
    const relayId = makeRelayId(r.threadId ?? r.channelId, r.messageId);
    const ownerRef = this.store.getByRelayId(relayId);
    const targets = new Set<string>();
    for (const p of this.gateway.activePersonas()) {
      // Subscription-driven reaction delivery must respect VIEW_CHANNEL; the
      // reacted message's author (ownerRef, added below) is notified regardless.
      if (this.gateway.personaSubscribed(p, r.channelId) &&
          this.personaCanViewChannelId(p, r.channelId)) targets.add(p);
    }
    if (ownerRef?.personaId) targets.add(ownerRef.personaId);
    const actor = { kind: 'user' as const, id: r.userId, name: r.userName };
    for (const personaId of targets) {
      if (kind === 'add') {
        this.gateway.dispatch(personaId, {
          type: 'reaction_add',
          channelId: r.channelId,
          threadId: r.threadId,
          messageId: relayId,
          reaction: { emoji: r.emoji, count: 1, kind: 'native', by: [actor] },
          messageSnippet: r.messageSnippet ?? undefined,
        });
      } else {
        this.gateway.dispatch(personaId, {
          type: 'reaction_remove',
          channelId: r.channelId,
          threadId: r.threadId,
          messageId: relayId,
          emoji: r.emoji,
          actor,
          messageSnippet: r.messageSnippet ?? undefined,
        });
      }
    }
  }

  private onPinsUpdate(channelId: string): void {
    for (const personaId of this.gateway.activePersonas()) {
      if (this.gateway.personaSubscribed(personaId, channelId) &&
          this.personaCanViewChannelId(personaId, channelId)) {
        this.gateway.dispatch(personaId, { type: 'pins_update', channelId });
      }
    }
  }

  private onDiscordDelete(channelId: string, messageId: string): void {
    this.history.invalidate(channelId);
    const ref = this.store.getByDiscordId(messageId);
    const relayId = ref?.relayId ?? messageId;
    const targetChannel = ref?.channelId ?? channelId;
    this.store.remove(messageId);
    // Gate like message/reaction delivery: only notify personas subscribed to the
    // channel (or whose own message was deleted). Without this, every persona
    // received delete events for every channel — context-eroding noise for
    // channels they don't even follow.
    for (const personaId of this.gateway.activePersonas()) {
      const subscribed = this.gateway.personaSubscribed(personaId, targetChannel);
      const owner = ref?.personaId === personaId;
      if (!subscribed && !owner) continue;
      // Owner is always told their own message was deleted; subscription-driven
      // delete notices respect VIEW_CHANNEL like every other ambient signal.
      if (subscribed && !owner &&
          !this.personaCanViewChannelId(personaId, targetChannel)) continue;
      this.gateway.dispatch(personaId, {
        type: 'message_delete',
        channelId: targetChannel,
        threadId: ref?.threadId,
        messageId: relayId,
      });
    }
  }

  // ── Builders / helpers ──

  private buildPortalMessage(inc: IncomingMessage): {
    message: PortalMessage;
    authorPersonaId?: string;
  } {
    const ref = this.store.ensureForDiscord(inc.id, () => ({
      channelId: inc.parentChannelId,
      threadId: inc.threadId,
      guildId: inc.guildId,
      discordMsgId: inc.id,
    }));

    // Resolve author. Our own webhook posts map back to a persona via the store.
    let authorPersonaId: string | undefined;
    let author: PortalMessage['author'];
    let echoPersonaId = ref.personaId;
    if (inc.webhookId && this.bot.ownsWebhook(inc.webhookId) && !echoPersonaId) {
      // The gateway echo of our own webhook post can arrive before the send
      // RPC's REST response records attribution — the ref exists but carries
      // no personaId yet, and the delivery would go out as the per-channel
      // webhook pseudo-user (portal#18). The username on an owned-webhook
      // post is the persona's displayName stamped at send time; when exactly
      // one persona matches it, that recovers the author. Ambiguity (two
      // personas sharing a displayName) falls through to the honest
      // webhook-user shape rather than guessing.
      //
      // Age gate (#19 review note 2): the race this recovers from is
      // seconds-wide, but this path also runs for OLD posts surfaced via
      // fetch_history with no store row — where matching against the
      // CURRENT roster can durably mis-attribute a message written before a
      // rename or a name reassignment. Recovery therefore applies only to
      // messages young enough to be the race; older unattributed webhook
      // posts keep the honest webhook-user shape.
      const ageMs = Date.now() - inc.timestamp.getTime();
      const named =
        ageMs <= ECHO_RECOVERY_MAX_AGE_MS
          ? this.identity.all().filter((c) => c.displayName === inc.authorName)
          : [];
      if (named.length === 1) {
        echoPersonaId = named[0].id;
        this.store.record({
          channelId: inc.parentChannelId,
          threadId: inc.threadId,
          guildId: inc.guildId,
          discordMsgId: inc.id,
          personaId: echoPersonaId,
          webhookId: inc.webhookId,
        });
      }
    }
    if (inc.webhookId && this.bot.ownsWebhook(inc.webhookId) && echoPersonaId) {
      authorPersonaId = echoPersonaId;
      const cfg = this.identity.get(echoPersonaId);
      author = {
        kind: 'persona',
        personaId: echoPersonaId,
        displayName: cfg?.displayName ?? inc.authorName,
        avatarUrl: cfg ? this.identity.avatarUrl(cfg) : '',
      };
    } else {
      author = {
        kind: 'user',
        userId: inc.webhookId ?? inc.authorId,
        username: inc.authorName,
        displayName: inc.authorDisplayName,
        bot: inc.isBot || !!inc.webhookId,
      };
    }

    const personas: string[] = [];
    if (inc.guildId) {
      for (const roleId of inc.mentionRoleIds) {
        const pid = this.roles.resolveRole(inc.guildId, roleId);
        if (pid) personas.push(pid);
      }
    }

    // Reply target lives in the same container; its id is deterministic, so we
    // can derive it without a store lookup (works across restarts).
    const replyToId = inc.replyToId
      ? makeRelayId(inc.threadId ?? inc.parentChannelId, inc.replyToId)
      : undefined;

    const message: PortalMessage = {
      id: ref.relayId,
      nativeId: inc.id,
      channelId: inc.parentChannelId,
      threadId: inc.threadId,
      guildId: inc.guildId,
      author,
      content: inc.content,
      // Render custom-emoji tokens (<:name:id> / <a:name:id>) down to :name: in
      // the human-readable field so message text reads legibly for the model.
      // The raw `content` keeps the full tokens for correlation/round-tripping.
      cleanContent: renderCustomEmojis(inc.cleanContent),
      attachments: inc.attachments,
      mentions: {
        personas,
        roles: inc.mentionRoleIds,
        users: inc.mentionUserIds,
        everyone: inc.mentionsEveryone,
      },
      replyToId,
      reactions: inc.reactions.map((r) => ({
        emoji: r.emoji,
        count: r.count,
        kind: 'native' as const,
        by: [],
      })),
      createdAt: inc.timestamp.toISOString(),
    };
    return { message, authorPersonaId };
  }

  /** Decode a fetch_history cursor: relay id (live or post-restart) or raw
   *  Discord snowflake. */
  private cursorToSnowflake(c?: string): string | undefined {
    if (!c) return undefined;
    const ref = this.store.getByRelayId(c);
    if (ref) return ref.discordMsgId;
    const parsed = parseRelayId(c);
    if (parsed) return parsed.discordMsgId;
    return /^\d+$/.test(c) ? c : undefined;
  }

  private toPortalChannel(
    meta: ChannelMeta,
    personaId: string,
    capabilities = this.capsFor(personaId, this.permChannelId(meta), meta.guildId),
  ): PortalChannel {
    return {
      id: meta.id,
      native: meta.id,
      guildId: meta.guildId,
      name: meta.name,
      type: meta.type,
      parentId: meta.parentId,
      archived: meta.archived,
      capabilities,
    };
  }

  /** The channel whose grant rows govern a meta. Threads carry none of their
   *  own — send/read/deliver all resolve to the parent (portal#17) — so a
   *  thread's directory caps are its parent's, and it is visible iff the
   *  parent is. Before this, a channel-scoped persona saw its threads with
   *  `[]` caps it could in fact exercise. */
  private permChannelId(meta: ChannelMeta): string {
    return meta.isThread && meta.parentId ? meta.parentId : meta.id;
  }

  /** Guild-level directory predicate (issue #27): served iff the relay serves
   *  the guild AND the persona holds some capability in it — the same
   *  predicate that decides whether it gets an addressing role there. */
  private guildVisible(personaId: string, guildId: string): boolean {
    return this.bot.isGuildAllowed(guildId) && this.personaCanAccessGuild(personaId, guildId);
  }

  private requireGuild(personaId: string, guildId: string): void {
    if (!this.guildVisible(personaId, guildId)) {
      throw rpcError(
        'FORBIDDEN',
        `Nothing was returned: you have no access to server ${JSON.stringify(guildId)} on this relay. ` +
          'Check the id: list_guilds shows the servers you can use. If you need this one, ask whoever runs this host.',
      );
    }
  }

  /** GatewayHooks.canSubscribe — the identify/register-time twin of the
   *  subscribe_channel VIEW_CHANNEL gate (a thread: its parent's, as there). */
  canSubscribe(personaId: string, channelId: string): boolean {
    const guildId = this.bot.channelForPerms(channelId)?.guildId ?? null;
    return this.capsFor(personaId, this.permIdOf(channelId), guildId).includes('VIEW_CHANNEL');
  }

  /** permChannelId for a raw id the persona sent: a cached thread's access
   *  is its parent's; anything else is checked as itself. */
  private permIdOf(channelId: string): string {
    const meta = this.bot.channelMetaFromCache(channelId);
    return meta ? this.permChannelId(meta) : channelId;
  }

  /** Whether a persona has any rights in a guild — gates addressing-role minting
   *  so we don't create Discord roles in guilds the persona can't touch. */
  private personaCanAccessGuild(personaId: string, guildId: string): boolean {
    return this.permissions.couldAccessGuild(
      personaId,
      guildId,
      (channelId) => this.bot.channelForPerms(channelId)?.guildId === guildId,
    );
  }

  private capsFor(personaId: string, channelId: string, guildId: string | null): Capability[] {
    if (!this.identity.get(personaId)) return [];
    // Allow-list gate: no capabilities in guilds the relay doesn't serve, even
    // for scope:{all} personas addressing raw channel ids (fail closed).
    if (guildId && !this.bot.isGuildAllowed(guildId)) return [];
    const allowed = this.permissions.resolve(personaId, guildId, channelId);
    const channel = this.bot.channelForPerms(channelId);
    const me = guildId ? this.bot.meIn(guildId) : null;
    return computeCapabilities(allowed, channel, me);
  }

  /** Refuse unless the persona holds `cap` where the relay checks
   *  `channelId`: a thread is checked against its parent (permChannelId), as
   *  sending, reading and delivery are — so a grant on the thread itself, or
   *  a guild-wide level its parent blocks, gives nothing there, and every
   *  RPC on a thread agrees with the directory and the admin panel. */
  private requireCap(personaId: string, channelId: string, cap: Capability): void {
    const guildId = this.bot.channelForPerms(channelId)?.guildId ?? null;
    const checked = this.permIdOf(channelId);
    if (!this.capsFor(personaId, checked, guildId).includes(cap)) {
      // A thread is checked as its parent, so the refusal names the channel
      // whose capabilities list_channels shows.
      const where = checked === channelId
        ? `in channel ${JSON.stringify(channelId)}`
        : `in channel ${JSON.stringify(checked)}, which thread ${JSON.stringify(channelId)} takes its access from`;
      throw rpcError(
        'FORBIDDEN',
        `Nothing ran: you don't have the ${cap} capability ${where}, ` +
          "so calling again won't change that. list_channels, with a guildId from list_guilds, shows each channel's capabilities; " +
          'if you need this one, ask whoever runs this host.',
      );
    }
  }

  /** Creation is authorized at its destination: the category, or the guild
   *  root when no category is supplied. Rights on a sibling channel never
   *  confer authority to create elsewhere in the guild. */
  private async createTextChannel(personaId: string, p: RpcParams<'create_text_channel'>): Promise<ChannelMeta> {
    const { guildId, name } = p;
    // A null categoryId asks for no category, the guild root, as it did before this gate.
    const categoryId = p.categoryId ?? undefined;
    if (typeof guildId !== 'string' || !guildId ||
        (categoryId !== undefined && (typeof categoryId !== 'string' || !categoryId))) {
      throw rpcError(
        'INVALID_PARAMS',
        'Nothing ran: guildId must be a non-empty string, and categoryId a non-empty string, or null or left out ' +
          "to create at the server's top level.",
      );
    }
    const noAccess = () => rpcError(
      'FORBIDDEN',
      `Nothing ran: you have no access to server ${JSON.stringify(guildId)} on this relay. ` +
        'Check the id: list_guilds shows the servers you can use. If you need this one, ask whoever runs this host.',
    );
    if (!this.identity.get(personaId) || !this.bot.isGuildAllowed(guildId)) throw noAccess();
    let category = categoryId === undefined ? undefined : this.bot.channelForPerms(categoryId);
    if (categoryId !== undefined && !category) {
      // REST can know a category before its gateway event arrives. Fetching
      // populates discord.js's cache, which the effective-capability check uses.
      await this.bot.getChannelMeta(categoryId);
      category = this.bot.channelForPerms(categoryId);
      // A mirror lookup may predate this newly fetched channel as well.
      if (category?.guildId === guildId) this.mirror.invalidateGuild(guildId);
    }
    // A persona with no access to the server gets the refusal a server the
    // relay doesn't serve gets, as list_channels gives both (requireGuild), so
    // no answer below tells it about the server. Only the time can differ: a
    // served server fetches an uncached category first, as send_message
    // fetches a thread it's given before its check. It runs after the fetch
    // because couldAccessGuild finds a channels-scoped grant through the
    // cache, so a grant on a category the cache has only just learned counts.
    if (!this.guildVisible(personaId, guildId)) throw noAccess();
    if (categoryId !== undefined) {
      if (!category || category.guildId !== guildId || category.type !== ChannelType.GuildCategory) {
        throw rpcError(
          'FORBIDDEN',
          `Nothing ran: ${JSON.stringify(categoryId)} isn't a category of server ${JSON.stringify(guildId)} that the ` +
            "relay can see. Check the id: list_channels, with that guildId, shows the server's categories and your " +
            'capabilities in each, and creating in one needs MANAGE_CHANNELS there. Leaving categoryId out creates ' +
            "at the server's top level, which needs MANAGE_CHANNELS across the server.",
        );
      }
      this.requireCap(personaId, categoryId, 'MANAGE_CHANNELS');
    } else {
      const allowed = this.permissions.resolveGuild(personaId, guildId);
      if (!allowed.has('MANAGE_CHANNELS')) {
        throw rpcError(
          'FORBIDDEN',
          `Nothing ran: creating a channel at the top level of server ${JSON.stringify(guildId)} needs ` +
            "MANAGE_CHANNELS across the server, which you don't have, so calling again won't change that. " +
            'Pass a categoryId where list_channels shows you MANAGE_CHANNELS, or, if you need this, ask whoever ' +
            'runs this host.',
        );
      }
      // The persona holds the right; a refusal past here is a Discord-side gap,
      // which a permissions.json edit can't fix. Say which, for the operator.
      const me = this.bot.meIn(guildId);
      if (!me) {
        console.error(`[portal-relay] create_text_channel in guild ${guildId}: the bot isn't in the guild`);
        throw rpcError(
          'FORBIDDEN',
          `Nothing ran: the relay's Discord bot isn't in server ${JSON.stringify(guildId)}, so it can't create a ` +
            'channel there. Only whoever runs this host can change that.',
        );
      }
      if (!me.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
        console.error(`[portal-relay] create_text_channel in guild ${guildId}: the bot lacks Manage Channels`);
        throw rpcError(
          'FORBIDDEN',
          `Nothing ran: the relay's Discord bot lacks Manage Channels in server ${JSON.stringify(guildId)}, so it ` +
            "can't create a channel at the server's top level. Only whoever runs this host can change that, in the " +
            "server's settings.",
        );
      }
    }
    // The final check runs in the same continuation as the bot call, with no
    // await between them. The bot's own guild fetch still precedes Discord's
    // create, so a revocation that lands during that fetch isn't seen.
    return this.bot.createTextChannel(guildId, name, categoryId);
  }

  private displayName(personaId: string): string {
    return this.identity.get(personaId)?.displayName ?? personaId;
  }
}

function isMirrorScope(scope: Scope): scope is { mirrorRole: string } | { mirrorRoles: string[] } {
  return 'mirrorRole' in scope || 'mirrorRoles' in scope;
}

/** resolveContainer's refusal. With a threadId it names the thread and the
 *  channel, so a caller knows which half to fix: the thread isn't a thread,
 *  or isn't one of that channel's. */
function containerNotFound(channelId: string, threadId?: string): Error & { code: string } {
  return threadId
    ? rpcError(
        'NOT_FOUND',
        `Nothing ran: ${JSON.stringify(threadId)} isn't a thread of channel ${JSON.stringify(channelId)}. ` +
          "Pass the thread's parent channel as channelId, with the thread's id as create_thread returns it " +
          "and as a message's threadId shows it.",
      )
    : rpcError(
        'NOT_FOUND',
        `Nothing ran: no channel ${JSON.stringify(channelId)} is visible to you. ` +
          'Check the id: list_channels, with a guildId from list_guilds, shows the channels you can use, with their ids.',
      );
}

/** The refusal for a message id the relay can't find; `outcome` says what didn't happen. */
function unknownMessage(messageId: string, outcome: string): Error & { code: string } {
  return rpcError(
    'NOT_FOUND',
    `The relay can't find message ${JSON.stringify(messageId)}, so ${outcome}. ` +
      'Check the id against what send_message, fetch_history or fetch_around gave; if it matches, ' +
      "the message may have been deleted, or its channel may be out of the relay's reach.",
  );
}

/** voice_join and voice_leave on a relay without voice transcription. */
function voiceNotSetUp(): Error & { code: string } {
  return rpcError(
    'UNAVAILABLE',
    "Voice isn't set up on this Portal relay, so nothing ran, and calling again won't change that. " +
      'If you need voice, ask whoever runs this host.',
  );
}

function rpcError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** Render custom-emoji tokens ('<:name:id>' / '<a:name:id>') down to ':name:'
 *  so message text reads legibly for the model. Unicode emoji are untouched. */
function renderCustomEmojis(text: string): string {
  return text.replace(/<a?:(\w+):\d+>/g, (_full, name: string) => `:${name}:`);
}
