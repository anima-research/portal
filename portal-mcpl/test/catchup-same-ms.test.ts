import { describe, test, expect, mock } from 'bun:test';

// Offline mocks so server-cc.ts pure helpers and fold methods run without installed workspace deps.
mock.module('@animalabs/mcpl-core', () => ({
  McplConnection: class {},
  textContent: (text: string) => ({ type: 'text', text }),
}));
mock.module('@animalabs/portal-client', () => ({
  PortalClient: class {},
  enroll: async () => ({}),
  fileCredsStore: () => ({ load: () => null, save: () => {} }),
}));
mock.module('@animalabs/portal-protocol', () => ({
  PORTAL_PROTOCOL_VERSION: 6,
}));

const { byCreatedAt, filterWindowMessages } = await import('../src/server-cc.js');

type MinimalMsg = {
  id: string;
  channelId: string;
  createdAt: string;
  content: string;
  author: { kind: 'user'; userId: string; username: string; displayName: string };
  attachments: [];
  mentions: [];
};

const mk = (id: string, createdAt: string): MinimalMsg => ({
  id,
  channelId: 'ch-1',
  createdAt,
  content: `msg ${id}`,
  author: { kind: 'user', userId: 'u1', username: 'bob', displayName: 'Bob' },
  attachments: [],
  mentions: [],
});

describe('issue #100: catch-up fold never skips same-millisecond messages at the watermark', () => {
  const T0 = '2026-01-01T00:00:05.000Z';
  const T1 = '2026-01-01T00:00:06.000Z';
  const T_BEFORE = '2026-01-01T00:00:04.999Z';
  const T_AFTER = '2026-01-01T00:00:06.001Z';

  test('filterWindowMessages includes a never-shown message in the watermark exact millisecond', () => {
    const shownAtWatermark = mk('1000', T0);
    const unshownTwin = mk('1001', T0);
    const newer = mk('1002', T1);
    const before = mk('0999', T_BEFORE);
    const after = mk('1003', T_AFTER);

    const seenIds = new Set(['1000']);
    const result = filterWindowMessages(
      [before, shownAtWatermark, unshownTwin, newer, after] as never[],
      T0,
      T1,
      seenIds,
    );

    expect(result.map((m) => m.id)).toEqual(['1001', '1002']);
  });

  test('filterWindowMessages includes same-ms twin when watermark === upto and seenIds lacks the twin', () => {
    const shown = mk('2000', T0);
    const unshown = mk('2001', T0);
    const seenIds = new Set(['2000']);

    const result = filterWindowMessages([shown, unshown] as never[], T0, T0, seenIds);
    expect(result.map((m) => m.id)).toEqual(['2001']);

    // Once shown and recorded in seenIds, it is not re-surfaced on the next wake.
    seenIds.add('2001');
    const second = filterWindowMessages([shown, unshown] as never[], T0, T0, seenIds);
    expect(second).toEqual([]);
  });

  test('byCreatedAt breaks same-millisecond ties deterministically by message id', () => {
    const a = mk('10002', T0);
    const b = mk('10001', T0);
    const c = mk('10003', T1);
    const sorted = [c, a, b].sort(byCreatedAt as never);
    expect(sorted.map((m) => m.id)).toEqual(['10001', '10002', '10003']);
  });
});
