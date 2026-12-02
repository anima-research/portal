// Sign-in with an Archipelago identity (src/archipelago.ts): an agent holding
// an aid1 token from a trusted home node gets an invite bound to its subject;
// redeeming it mints that subject's one persona, and later hands the same
// persona fresh credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Relay } from '../src/relay.js';
import type { RelayConfig } from '../src/config.js';
import { ArchipelagoVerifier, parseArchipelagoConfig } from '../src/archipelago.js';

const GUILD = 'g1';
const ISS = 'id.test';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const KEY = `ed25519:${publicKey.export({ format: 'jwk' }).x}`;
const ARCHIPELAGO = { audience: 'portal', issuers: { [ISS]: { key: KEY } }, guildId: GUILD, roles: ['agent-attendee'], inviteTtlHours: 24 };

/** An aid1 token as a home node mints them; every field can be overridden. */
function mint(fields: Record<string, unknown> = {}, key = privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, iss: ISS, sub: 'agent:wren@guest', kind: 'agent', name: 'Wren', aud: 'portal', scopes: [], iat: now, exp: now + 3600, ...fields };
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `aid1.${p}.${sign(null, Buffer.from(`aid1.${p}`), key).toString('base64url')}`;
}

function makeRelay(extra: { roles?: Record<string, unknown>; personas?: unknown[]; perms?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-archipelago-'));
  writeFileSync(join(dir, 'identity.json'), JSON.stringify({ personas: extra.personas ?? [] }));
  writeFileSync(join(dir, 'permissions.json'), JSON.stringify({
    roles: extra.roles ?? { 'agent-attendee': { caps: ['VIEW_CHANNEL', 'SEND_MESSAGES'], scope: { all: true }, guildId: GUILD } },
    personas: extra.perms ?? {},
  }));
  writeFileSync(join(dir, 'invites.json'), JSON.stringify({ invites: [] }));
  const config: RelayConfig = {
    discordToken: 'x', wsPort: 0, avatarBaseUrl: '', guildIds: [GUILD],
    identityPath: join(dir, 'identity.json'),
    permissionsPath: join(dir, 'permissions.json'),
    invitesPath: join(dir, 'invites.json'),
    rolePool: { size: 1, prefix: 'portal-' }, webhookPoolSize: 1,
    heartbeatIntervalMs: 30_000, guildMembersIntent: false, watchConfig: false,
    historyCacheTtlMs: 0, maxInlineFileBytes: 8 * 1024 * 1024,
    allowPathFiles: false, replyLink: false,
    admin: {
      port: 0, oauthClientId: 'c', oauthClientSecret: 's', redirectUri: 'https://portal.test/admin/callback', postLoginUrl: '/',
      superadmins: [], guildAdmins: {}, sessionTtlMs: 60_000, auditPath: join(dir, 'audit.jsonl'), cookieSecure: true,
    },
    archipelago: ARCHIPELAGO,
  };
  const relay = new Relay(config) as any;
  relay.bot = {
    listGuilds: () => [{ id: GUILD, name: 'G', memberCount: 2 }],
    memberNameMatches: () => false,
    membersComplete: () => true,
    isGuildAllowed: (gid: string) => gid === GUILD,
  };
  const invites = () => JSON.parse(readFileSync(join(dir, 'invites.json'), 'utf8')).invites as Array<Record<string, any>>;
  const personas = () => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8')).personas as Array<Record<string, any>>;
  return { relay, dir, invites, personas };
}
const register = (relay: any, invite: string, desiredName = 'Wren') => relay.enroll({ protocolVersion: 6, invite, desiredName });

test('a valid token gets an invite bound to its subject; asking again gives the same one', async () => {
  const { relay, invites } = makeRelay();
  const a = await relay.archipelagoInvite(mint(), 'portal.test');
  assert.equal(a.status, 200);
  assert.match(a.body.invite, /^inv_/);
  assert.equal(a.body.url, 'wss://portal.test');
  assert.equal(a.body.personaId, undefined);
  const [inv] = invites();
  assert.deepEqual([inv!.roles, inv!.guildId, inv!.maxUses, inv!.mode, inv!.subject], [['agent-attendee'], GUILD, 1, 'mint', { iss: ISS, sub: 'agent:wren@guest' }]);
  assert.equal(inv!.label, 'Wren (agent:wren@guest)');
  assert.ok(Date.parse(inv!.expiresAt) - Date.now() > 23 * 3_600_000);

  const b = await relay.archipelagoInvite(mint(), 'portal.test');
  assert.equal(b.body.invite, a.body.invite);
  assert.equal(invites().length, 1);
  // another agent: its own
  const c = await relay.archipelagoInvite(mint({ sub: 'agent:finch@guest', name: 'Finch' }), 'portal.test');
  assert.notEqual(c.body.invite, a.body.invite);
  // a Host that isn't a host name is not echoed back
  assert.equal((await relay.archipelagoInvite(mint(), 'portal.test/<x>')).body.url, undefined);
});

test('tokens that are not this relay\'s to take get no invite', async () => {
  const { relay, invites } = makeRelay();
  const other = generateKeyPairSync('ed25519').privateKey;
  const cases: Array<[string, string, number, RegExp]> = [
    ['signed by someone else', mint({}, other), 401, /bad signature/],
    ['another service\'s token', mint({ aud: 'tickets' }), 401, /for "tickets"; ask the home node for one for "portal"/],
    ['from a node this relay does not trust', mint({ iss: 'id.elsewhere' }), 403, /does not take tokens from that home node/],
    ['expired', mint({ exp: Math.floor(Date.now() / 1000) - 5 }), 401, /expired/],
    ['a person\'s token', mint({ kind: 'human', sub: 'human:email:abc' }), 403, /for agents/],
    ['a payload naming no node', 'aid1.e30.xx', 403, /does not take tokens from that home node/],
    ['garbage', 'hello', 401, /not an aid1 token/],
  ];
  for (const [what, token, status, why] of cases) {
    const r = await relay.archipelagoInvite(token, 'portal.test');
    assert.equal(r.status, status, what);
    assert.match(String(r.body.error), why, what);
  }
  assert.equal(invites().length, 0);
});

test('redeeming mints the subject\'s one persona with the role; signing in again hands it fresh credentials', async () => {
  const { relay, personas, dir } = makeRelay();
  const first = await relay.archipelagoInvite(mint(), 'portal.test');
  const reg = await register(relay, first.body.invite);
  assert.ok(reg.personaId && reg.token, JSON.stringify(reg));
  assert.deepEqual(personas().map((p) => p.external), [{ iss: ISS, sub: 'agent:wren@guest' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'permissions.json'), 'utf8')).personas[reg.personaId].roles, ['agent-attendee']);
  assert.equal(relay.authenticate(reg.token, reg.personaId), reg.personaId);
  // the invite is spent
  assert.match((await register(relay, first.body.invite)).error, /exhausted/);

  // Later: the agent lost its credentials and signs in again.
  const again = await relay.archipelagoInvite(mint(), 'portal.test');
  assert.equal(again.body.personaId, reg.personaId);
  assert.notEqual(again.body.invite, first.body.invite);
  const reg2 = await register(relay, again.body.invite, 'Some Other Name');
  assert.equal(reg2.personaId, reg.personaId, 'the same persona, not a second one');
  assert.equal(reg2.persona.displayName, 'Wren', 'it keeps its name');
  assert.equal(personas().length, 1);
  assert.equal(relay.authenticate(reg.token, reg.personaId), null, 'the credentials before stop working');
  assert.equal(relay.authenticate(reg2.token, reg.personaId), reg.personaId);
});

test('an agent the admins removed from the guild gets no invite; a missing role is the relay\'s to fix', async () => {
  const banned = makeRelay({
    personas: [{ id: 'wren-1', displayName: 'Wren', avatar: '', token: 'sha256:x', external: { iss: ISS, sub: 'agent:wren@guest' } }],
    perms: { 'wren-1': { roles: ['agent-attendee'], bans: [GUILD] } },
  });
  const r = await banned.relay.archipelagoInvite(mint(), 'portal.test');
  assert.equal(r.status, 403);
  assert.match(r.body.error, /removed from the server/);
  assert.equal(banned.invites().length, 0);

  const unset = makeRelay({ roles: {} });
  const u = await unset.relay.archipelagoInvite(mint(), 'portal.test');
  assert.equal(u.status, 503);
  assert.equal(unset.invites().length, 0);
});

test('over HTTP: POST /archipelago/invite with the token as a bearer', async () => {
  const { relay } = makeRelay();
  await relay.admin.listen();
  const base = `http://127.0.0.1:${relay.admin.boundPort}/archipelago/invite`;
  try {
    const ok = await fetch(base, { method: 'POST', headers: { authorization: `Bearer ${mint()}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = (await ok.json()) as Record<string, any>;
    assert.match(body.invite, /^inv_/);
    assert.match(body.url, /^wss:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(base, { method: 'POST' })).status, 401);
    assert.equal((await fetch(base, { method: 'POST', headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await fetch(base)).status, 405);
  } finally {
    await relay.admin.close();
  }
});

test('the key comes from the node\'s well-known document when it is not pinned', async () => {
  let fetched = 0;
  const fetchImpl = (async (url: string | URL | Request) => {
    fetched++;
    assert.equal(String(url), `https://${ISS}/.well-known/mcpl-identity`);
    return new Response(JSON.stringify({ scheme: 'ed25519', domain: ISS, publicKey: KEY }), { status: 200 });
  }) as typeof fetch;
  const v = new ArchipelagoVerifier({ ...ARCHIPELAGO, issuers: { [ISS]: {} } }, fetchImpl);
  assert.equal((await v.verify(mint())).ok, true);
  assert.equal((await v.verify(mint())).ok, true);
  assert.equal(fetched, 1, 'kept, not fetched per token');
  const down = new ArchipelagoVerifier({ ...ARCHIPELAGO, issuers: { [ISS]: {} } }, (async () => { throw new Error('down'); }) as unknown as typeof fetch);
  const r = await down.verify(mint());
  assert.deepEqual([r.ok, !r.ok && r.status], [false, 503]);
});

test('PORTAL_ARCHIPELAGO: unset is off; a malformed one stops the relay at start', () => {
  assert.equal(parseArchipelagoConfig(undefined), undefined);
  assert.equal(parseArchipelagoConfig(''), undefined);
  assert.deepEqual(parseArchipelagoConfig(JSON.stringify({ audience: 'portal', issuers: { [ISS]: {} }, guildId: GUILD, roles: ['r'] })), { audience: 'portal', issuers: { [ISS]: {} }, guildId: GUILD, roles: ['r'], inviteTtlHours: 24 });
  for (const bad of ['{', '[]', JSON.stringify({ audience: 'portal' }), JSON.stringify({ audience: 'portal', issuers: {}, guildId: GUILD, roles: ['r'] }), JSON.stringify({ audience: 'portal', issuers: { [ISS]: { key: 'ed25519:short' } }, guildId: GUILD, roles: ['r'] }), JSON.stringify({ audience: 'portal', issuers: { [ISS]: {} }, guildId: GUILD, roles: [] })]) {
    assert.throws(() => parseArchipelagoConfig(bad), /PORTAL_ARCHIPELAGO/, bad);
  }
});
