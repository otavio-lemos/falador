/**
 * queue.test.ts — Testes unitários para BoundedEdge (TTL via opts.ttlMs e env.ttl).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundedEdge } from '../src/queue.ts';
import type { Envelope } from '../src/types.ts';

function makeEnv(seq: number, ts: number, ttl?: number): Envelope {
  return { seq, ts, payload: { text: `msg-${seq}` }, ...(ttl !== undefined ? { ttl } : {}) };
}

test('BoundedEdge expira envelopes sem env.ttl quando opts.ttlMs vence', async () => {
  let now = 1000;
  const clock = { now: () => now };
  const events: Array<{ kind: 'overflow' | 'expired'; dropped: number }> = [];
  const edge = new BoundedEdge('a.out->b.in', { capacity: 8, overflow: 'drop_oldest', ttlMs: 50 }, clock, (e) => {
    events.push(e);
  });

  await edge.push(makeEnv(1, 1000));
  await edge.push(makeEnv(2, 1030));

  now = 1060; // env 1 expirou (60 > 50); env 2 ainda válido (30 <= 50)
  const got = await edge.take();
  assert.equal(got?.seq, 2);
  assert.equal(edge.stats.expired, 1);
  assert.equal(edge.stats.delivered, 1);
  assert.deepEqual(events, [{ kind: 'expired', dropped: 1 }]);
});

test('BoundedEdge em overflow=block expira envelope sem env.ttl ao desbloquear após opts.ttlMs', async () => {
  let now = 1000;
  const clock = { now: () => now };
  const events: Array<{ kind: 'overflow' | 'expired'; dropped: number }> = [];
  const edge = new BoundedEdge('a.out->b.in', { capacity: 1, overflow: 'block', ttlMs: 40 }, clock, (e) => {
    events.push(e);
  });

  await edge.push(makeEnv(1, 1000));

  let pushed = false;
  const blockedPush = edge.push(makeEnv(2, 1000)).then(() => {
    pushed = true;
  });

  await Promise.resolve();
  assert.equal(pushed, false);

  now = 1050; // ambos vencidos; takeNow libera espaço e expiredNow expira env 1
  const first = edge.takeNow();
  assert.equal(first, null);

  await blockedPush;
  assert.equal(pushed, true);
  assert.equal(edge.depth, 0);
  assert.equal(edge.stats.expired, 2);
  assert.deepEqual(events, [
    { kind: 'expired', dropped: 1 },
    { kind: 'expired', dropped: 1 },
  ]);
});

test('env.ttl explícito continua sobrescrevendo opts.ttlMs', async () => {
  let now = 1000;
  const clock = { now: () => now };
  const edge = new BoundedEdge('a.out->b.in', { capacity: 8, overflow: 'drop_oldest', ttlMs: 50 }, clock, () => {});

  await edge.push(makeEnv(1, 1000, 10)); // expira em 10ms
  await edge.push(makeEnv(2, 1000, 200)); // expira em 200ms

  now = 1020; // env 1 expirou (20 > 10), env 2 válido (20 <= 200)
  const got = await edge.take();
  assert.equal(got?.seq, 2);
  assert.equal(edge.stats.expired, 1);
});
