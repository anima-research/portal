import { describe, test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  AuditLog,
  auditCode,
  auditCodeFingerprint,
  redactInviteForAudit,
} from '../src/admin/audit.js';

describe('security issue #106: live invite codes are never written plaintext to on-disk audit log', () => {
  const LIVE_CODE = 'inv_AbCdEfGhIjKlMnOpQrStUvWx'; // 28 chars (inv_ + 24)
  const SHORT_CODE = 'my-secret-invite'; // < 28 chars

  test('auditCode redacts long codes to 12-char prefix and hides short codes completely', () => {
    expect(auditCode(LIVE_CODE)).toBe('inv_AbCdEfGh…');
    expect(auditCode(LIVE_CODE)).not.toContain('MnOpQrStUvWx');
    expect(auditCode(SHORT_CODE)).toBe('(code hidden)');
  });

  test('auditCodeFingerprint returns deterministic non-reversible sha256 fingerprint', () => {
    const fp1 = auditCodeFingerprint(LIVE_CODE);
    const fp2 = auditCodeFingerprint(LIVE_CODE);
    const fpOther = auditCodeFingerprint(LIVE_CODE + 'x');
    expect(fp1).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpOther);
    expect(fp1).not.toContain(LIVE_CODE);
  });

  test('redactInviteForAudit removes plaintext code and writes redacted prefix + codeSha256 to AuditLog', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portal-audit-106-'));
    try {
      const auditPath = join(dir, 'audit.jsonl');
      const audit = new AuditLog(auditPath);

      const liveInvite = {
        code: LIVE_CODE,
        label: 'guest invite',
        guildId: 'g1',
        maxUses: 1,
        uses: 0,
      };
      const safe = redactInviteForAudit(liveInvite);
      audit.append({
        actor: { id: 'admin-1', name: 'Admin', kind: 'admin' },
        action: 'invite.mint',
        target: auditCode(liveInvite.code),
        guildId: 'g1',
        ok: true,
        after: safe,
      });

      const rawDisk = readFileSync(auditPath, 'utf8');
      expect(rawDisk).not.toContain(LIVE_CODE);
      expect(rawDisk).toContain('inv_AbCdEfGh…');
      expect(rawDisk).toContain(auditCodeFingerprint(LIVE_CODE));

      const records = audit.read({ guildId: 'g1' });
      expect(records).toHaveLength(1);
      expect(records[0]!.target).toBe('inv_AbCdEfGh…');
      expect((records[0]!.after as { code: string; codeSha256: string }).code).toBe('inv_AbCdEfGh…');
      expect((records[0]!.after as { code: string; codeSha256: string }).codeSha256).toBe(
        auditCodeFingerprint(LIVE_CODE),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('admin/server.ts, slash.ts, and relay.ts all redact invite codes before calling audit.append', () => {
    const adminSrc = readFileSync(new URL('../src/admin/server.ts', import.meta.url), 'utf8');
    const slashSrc = readFileSync(new URL('../src/slash.ts', import.meta.url), 'utf8');
    const relaySrc = readFileSync(new URL('../src/relay.ts', import.meta.url), 'utf8');

    // Admin mint & revoke must use auditCode + redactInviteForAudit, never raw inv.code or raw inv
    expect(adminSrc).not.toContain("action: 'invite.mint', target: inv.code");
    expect(adminSrc).not.toContain("action: 'invite.revoke', target: code");
    expect(adminSrc).toContain('after: redactInviteForAudit(inv)');
    expect(adminSrc).toContain('before: redactInviteForAudit(inv)');

    // Slash /invite must pass auditCode(code), never raw code
    expect(slashSrc).not.toContain("this.audit(inv, 'slash.invite', code,");
    expect(slashSrc).toContain("this.audit(inv, 'slash.invite', auditCode(code),");
    expect(slashSrc).toContain('codeSha256: auditCodeFingerprint(code)');

    // Relay RPC mint uses auditCode + fingerprint
    expect(relaySrc).toContain('target: auditCode(code)');
    expect(relaySrc).toContain('codeSha256: auditCodeFingerprint(code)');
  });
});
