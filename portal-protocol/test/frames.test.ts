import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PORTAL_PROTOCOL_VERSION,
  dispatch,
  dispatchEphemeral,
  isClientFrame,
  isRpcRequest,
  isServerFrame,
  parseClientFrame,
  parseServerFrame,
  rpcErr,
  rpcOk,
} from '../src/index.js';
import type { ClientFrame, PortalEvent, ServerFrame } from '../src/index.js';

test('identify, register, resume, heartbeat, and rpc are valid client frames', () => {
  const frames: ClientFrame[] = [
    { op: 'identify', d: { protocolVersion: PORTAL_PROTOCOL_VERSION, token: 't', personaId: 'p1' } },
    { op: 'register', d: { protocolVersion: PORTAL_PROTOCOL_VERSION, invite: 'inv_abc', desiredName: 'bot' } },
    { op: 'resume', d: { sessionId: 's1', seq: 42 } },
    { op: 'heartbeat', d: { seq: 42 } },
    { op: 'rpc', d: { id: 'req-1', method: 'send_message', params: { channelId: 'c1', content: 'hi' } } },
  ];
  for (const frame of frames) {
    assert.ok(isClientFrame(frame), `expected valid client frame for op=${frame.op}`);
    assert.deepEqual(parseClientFrame(JSON.stringify(frame)), frame);
  }
});

test('rpc client frame requires a well-formed request object and rejects arrays/missing fields', () => {
  assert.ok(
    isClientFrame({ op: 'rpc', d: { id: '1', method: 'send_message', params: { channelId: 'c' } } }),
  );
  assert.equal(isClientFrame({ op: 'rpc', d: { id: '1' } }), false);
  assert.equal(isClientFrame({ op: 'rpc', d: { id: 1, method: 'x', params: {} } }), false);
  assert.equal(isClientFrame({ op: 'rpc', d: { id: '1', method: 'x', params: [] } }), false);
  assert.equal(isClientFrame({ op: 'rpc', d: [] }), false);
  assert.equal(isRpcRequest({ id: '1', method: 'm', params: {} }), true);
  assert.equal(isRpcRequest({ id: '1', method: 'm', params: null }), false);
  assert.equal(isRpcRequest([]), false);
});

test('malformed client frames, unknown ops, arrays, and bad JSON are rejected', () => {
  assert.equal(isClientFrame({ op: 'nope', d: {} }), false);
  assert.equal(isClientFrame({ op: 'heartbeat_ack' }), false);
  assert.equal(isClientFrame({ op: 'identify' }), false);
  assert.equal(isClientFrame({ op: 'identify', d: [] }), false);
  assert.equal(isClientFrame({ op: 'identify', d: null }), false);
  assert.equal(isClientFrame([]), false);
  assert.equal(isClientFrame(null), false);
  assert.equal(isClientFrame('identify'), false);
  assert.equal(parseClientFrame('{not json'), null);
  assert.equal(parseClientFrame('[]'), null);
  assert.equal(parseClientFrame('{"op":"unknown","d":{}}'), null);
});

test('all server frame ops validate and round-trip through parseServerFrame', () => {
  const frames: ServerFrame[] = [
    { op: 'hello', d: { protocolVersion: PORTAL_PROTOCOL_VERSION, heartbeatIntervalMs: 30_000 } },
    { op: 'heartbeat_ack' },
    { op: 'resumed', d: { replayedEvents: 3 } },
    { op: 'invalid_session', d: { resumable: false, reason: 'expired' } },
    dispatch(7, { type: 'message_delete', channelId: 'c1', messageId: 'm1' }),
    dispatchEphemeral({ type: 'message_delete', channelId: 'c1', messageId: 'm2' }),
    rpcOk('1', { messageId: 'm9' }),
    rpcErr('2', 'FORBIDDEN', 'nope'),
  ];
  for (const frame of frames) {
    assert.ok(isServerFrame(frame), `expected valid server frame for op=${frame.op}`);
    assert.deepEqual(parseServerFrame(JSON.stringify(frame)), frame);
  }
});

test('server frame guards reject missing seq, missing event type, array payloads, and invalid JSON', () => {
  assert.equal(isServerFrame({ op: 'dispatch', d: { type: 'message_delete' } }), false);
  assert.equal(isServerFrame({ op: 'dispatch', seq: '7', d: { type: 'message_delete' } }), false);
  assert.equal(isServerFrame({ op: 'dispatch', seq: 7, d: {} }), false);
  assert.equal(isServerFrame({ op: 'dispatch', seq: 7, d: [] }), false);
  assert.equal(isServerFrame({ op: 'dispatch_ephemeral', d: {} }), false);
  assert.equal(isServerFrame({ op: 'dispatch_ephemeral', d: null }), false);
  assert.equal(isServerFrame({ op: 'hello', d: [] }), false);
  assert.equal(isServerFrame({ op: 'hello' }), false);
  assert.equal(isServerFrame({ op: 'identify', d: {} }), false);
  assert.equal(isServerFrame([]), false);
  assert.equal(parseServerFrame('{broken'), null);
  assert.equal(parseServerFrame('42'), null);
});

test('dispatch frame round-trips through JSON and validates', () => {
  const ev: PortalEvent = {
    type: 'message_delete',
    channelId: 'c1',
    messageId: 'm1',
  };
  const frame = dispatch(7, ev);
  const json = JSON.stringify(frame);
  const back = parseServerFrame(json);
  assert.ok(back !== null);
  assert.equal(back.op, 'dispatch');
  if (back.op === 'dispatch') {
    assert.equal(back.seq, 7);
    assert.deepEqual(back.d, ev);
  }
});

test('dispatchEphemeral carries no seq and validates cleanly', () => {
  const ev: PortalEvent = {
    type: 'message_delete',
    channelId: 'c1',
    messageId: 'm-eph',
  };
  const frame = dispatchEphemeral(ev);
  assert.ok(isServerFrame(frame));
  assert.equal(frame.op, 'dispatch_ephemeral');
  assert.equal('seq' in frame, false);
});

test('rpc result constructors produce valid rpc_result frames', () => {
  const ok = rpcOk('1', { messageId: 'm9' });
  assert.ok(isServerFrame(ok));
  assert.equal(ok.op, 'rpc_result');
  if (ok.op === 'rpc_result') {
    assert.equal(ok.d.ok, true);
    assert.equal(ok.d.id, '1');
  }
  const err = rpcErr('2', 'FORBIDDEN', 'nope');
  assert.ok(isServerFrame(err));
  assert.equal(err.op, 'rpc_result');
  if (err.op === 'rpc_result') {
    assert.equal(err.d.ok, false);
    assert.equal(err.d.error.code, 'FORBIDDEN');
    assert.equal(err.d.error.message, 'nope');
  }
});
