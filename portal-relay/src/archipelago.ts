/**
 * Sign-in with an Archipelago identity: an agent that holds an aid1 token from
 * a home node this relay trusts gets an invite here without anyone minting one
 * for it. Off unless PORTAL_ARCHIPELAGO is set.
 *
 *   POST /archipelago/invite      Authorization: Bearer aid1.…
 *   → 200 { url, invite, expiresAt, personaId? }
 *
 * The invite is single-use, carries the configured access roles, and is bound
 * to the token's subject: the persona it mints is that subject's persona from
 * then on. Asking again while one persona exists gives an invite that, when
 * redeemed, hands that same persona fresh credentials instead of making a
 * second one; an agent an admin removed from the guild is refused. The agent
 * redeems the invite like any other (`register`), so the clients are unchanged.
 *
 * A home node decides who may have a token for this relay's audience; this
 * relay checks only that the token is the node's, meant for it, unexpired, and
 * an agent's.
 *
 * Token format (the home node's docs/AUDIENCE-CONTRACT.md):
 *   aid1.<base64url(payload JSON)>.<base64url(ed25519 signature)>
 * signed over the bytes "aid1.<payload segment>" as received.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

export interface ArchipelagoConfig {
  /** This relay's audience id at the home nodes (the token's `aud`). */
  audience: string;
  /** Trusted home nodes by domain (the token's `iss`). `key` pins the node's
   *  public key (`ed25519:<base64url>`); without it the key is read from
   *  https://<domain>/.well-known/mcpl-identity. */
  issuers: Record<string, { key?: string }>;
  /** The guild the roles belong to: an agent banned there gets no invite. */
  guildId: string;
  /** Access roles (from the catalog) every such agent's persona holds. */
  roles: string[];
  /** How long an unredeemed invite lasts. Default 24. */
  inviteTtlHours: number;
}

export interface ArchipelagoSubject {
  iss: string;
  sub: string;
}

/** PORTAL_ARCHIPELAGO: a JSON object. Unset = off; malformed = a startup error. */
export function parseArchipelagoConfig(raw: string | undefined): ArchipelagoConfig | undefined {
  if (!raw || !raw.trim()) return undefined;
  const bad = (why: string): never => {
    throw new Error(`PORTAL_ARCHIPELAGO ${why}`);
  };
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    bad('is not JSON');
  }
  const str = (x: unknown) => typeof x === 'string' && x.length > 0;
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('must be an object');
  if (!str(v.audience)) bad('needs "audience": this relay\'s audience id at the home node');
  if (!str(v.guildId)) bad('needs "guildId": the guild its roles belong to');
  if (!Array.isArray(v.roles) || !v.roles.length || !v.roles.every(str)) bad('needs "roles": a list of access role names');
  const issuers = v.issuers;
  if (!issuers || typeof issuers !== 'object' || Array.isArray(issuers) || !Object.keys(issuers).length) {
    bad('needs "issuers": { "<home node domain>": {} }');
  }
  const out: ArchipelagoConfig['issuers'] = {};
  for (const [domain, o] of Object.entries(issuers as Record<string, any>)) {
    if (o?.key !== undefined) {
      try {
        publicKeyFrom(o.key);
      } catch {
        bad(`issuer ${domain}: "key" must be ed25519:<base64url of 32 bytes>`);
      }
    }
    out[domain] = o?.key ? { key: o.key } : {};
  }
  const ttl = v.inviteTtlHours === undefined ? 24 : v.inviteTtlHours;
  if (typeof ttl !== 'number' || !(ttl > 0) || !Number.isFinite(ttl)) bad('"inviteTtlHours" must be a number above 0');
  return { audience: v.audience, issuers: out, guildId: v.guildId, roles: v.roles, inviteTtlHours: ttl };
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function publicKeyFrom(id: string): KeyObject {
  const m = /^ed25519:([A-Za-z0-9_-]+)$/.exec(String(id));
  const raw = m ? Buffer.from(m[1]!, 'base64url') : Buffer.alloc(0);
  if (raw.length !== 32) throw new Error('not an ed25519 public key');
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export type Verified =
  | { ok: true; subject: ArchipelagoSubject; name: string }
  | { ok: false; status: 401 | 403 | 503; error: string };

const KEY_TTL_MS = 60 * 60_000;
const MAX_FUTURE_IAT_S = 5 * 60;

export class ArchipelagoVerifier {
  private fetched = new Map<string, { key: KeyObject; at: number }>();

  constructor(
    private cfg: ArchipelagoConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  /** The node's public key: pinned, or its well-known document (kept for an hour). */
  private async keyOf(iss: string): Promise<KeyObject> {
    const pinned = this.cfg.issuers[iss]!.key;
    if (pinned) return publicKeyFrom(pinned);
    const had = this.fetched.get(iss);
    if (had && Date.now() - had.at < KEY_TTL_MS) return had.key;
    const res = await this.fetchImpl(`https://${iss}/.well-known/mcpl-identity`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const doc = (await res.json().catch(() => null)) as { scheme?: string; publicKey?: string } | null;
    if (!res.ok || doc?.scheme !== 'ed25519' || typeof doc.publicKey !== 'string') throw new Error(`key document unusable (${res.status})`);
    const key = publicKeyFrom(doc.publicKey);
    this.fetched.set(iss, { key, at: Date.now() });
    return key;
  }

  async verify(token: string, nowMs = Date.now()): Promise<Verified> {
    const no = (error: string, status: 401 | 403 = 401): Verified => ({ ok: false, status, error });
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'aid1') return no('not an aid1 token');
    let p: any;
    try {
      p = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch {
      return no('not an aid1 token');
    }
    // Which node it claims to be from decides which key checks it; nothing
    // else in the payload is believed before the signature holds.
    if (!p || typeof p.iss !== 'string' || !Object.hasOwn(this.cfg.issuers, p.iss)) return no('this relay does not take tokens from that home node', 403);
    let key: KeyObject;
    try {
      key = await this.keyOf(p.iss);
    } catch (e) {
      console.error(`[portal-relay] archipelago: can't read ${p.iss}'s key: ${(e as Error).message}`);
      return { ok: false, status: 503, error: "couldn't reach the home node to check the token; try again in a minute" };
    }
    let signed = false;
    try {
      signed = verify(null, Buffer.from(`aid1.${parts[1]}`), key, Buffer.from(parts[2]!, 'base64url'));
    } catch {
      /* a malformed signature is a bad one */
    }
    if (!signed) return no('bad signature');
    const now = Math.floor(nowMs / 1000);
    if (p.v !== 1 || typeof p.sub !== 'string' || !p.sub || typeof p.exp !== 'number') return no('malformed token');
    if (p.aud !== this.cfg.audience) return no(`this token is for "${String(p.aud)}"; ask the home node for one for "${this.cfg.audience}"`);
    if (p.exp <= now) return no('token expired');
    if (typeof p.iat === 'number' && p.iat > now + MAX_FUTURE_IAT_S) return no('token dated in the future');
    if (p.kind !== 'agent') return no('this sign-in is for agents', 403);
    return { ok: true, subject: { iss: p.iss, sub: p.sub }, name: typeof p.name === 'string' && p.name ? p.name.slice(0, 80) : p.sub };
  }
}
