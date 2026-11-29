import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { bridgeConfig, removeDir, tempDir } from './helpers.ts';
import { DeliveryQueues } from '../src/event-delivery.ts';
import { EventService } from '../src/mcp-events.ts';
import {
  MatchDiagnostics,
  MAX_MATCH_DIAGNOSTICS,
  MAX_QUEUE_DIAGNOSTICS,
  diagnosticId,
  emitDiagnostic,
  wireId,
  type DiagnosticRecord,
} from '../src/event-diagnostics.ts';
import {
  CallbackError,
  type CallbackFailureReason,
  type CallbackRequest,
  type CallbackResponse,
} from '../src/webhook.ts';

const SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const EVENT_ID = `sub_${'a'.repeat(32)}`;
const TARGET = { id: EVENT_ID, url: 'https://hooks.example.com/mcp-events', secret: SECRET };
const EVENT = { name: 'task.completed' as const, data: { taskId: 'task-a', status: 'done' } };
const POLICY = { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {} };
const CAPACITY = 100;
const TASK = 'task-private';
const TIMESTAMP = '2026-11-28T00:00:00Z';
const REFUSED = 'full-refused';

// Makes createHash throw only for one exact value, leaving event id hashing alone. Builtin named
// exports are live after syncBuiltinESMExports, so this exercises the production import binding.
function installHashFailure(value: string) {
  const real = crypto.createHash;
  const poisoned = ((
    algorithm: Parameters<typeof crypto.createHash>[0],
    options?: Parameters<typeof crypto.createHash>[1],
  ) => {
    const hash = real(algorithm, options);
    const update = hash.update.bind(hash) as (...args: unknown[]) => crypto.Hash;
    (hash as { update: (...args: unknown[]) => crypto.Hash }).update = (...args) => {
      if (args[0] === value) throw new Error('diagnostic hash failed');
      return update(...args);
    };
    return hash;
  }) as typeof crypto.createHash;
  crypto.createHash = poisoned;
  syncBuiltinESMExports();
  return () => {
    crypto.createHash = real;
    syncBuiltinESMExports();
  };
}

function deferredSender() {
  const delivered: string[] = [];
  let waiting: Array<(response: CallbackResponse) => void> = [];
  const sender = (request: CallbackRequest) => {
    delivered.push(String(request.headers['webhook-id']));
    return new Promise<CallbackResponse>((resolve) => waiting.push(resolve));
  };
  const flush = () => {
    const pending = waiting;
    waiting = [];
    for (const resolve of pending) resolve({ status: 200, body: '{}' });
  };
  return { sender, delivered, flush };
}

async function settle(queues: DeliveryQueues, flush: () => void) {
  let idle = false;
  const done = queues.waitForIdle().then(() => {
    idle = true;
  });
  const deadline = Date.now() + 10_000;
  while (!idle) {
    assert.ok(Date.now() < deadline, 'delivery queue did not drain');
    flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await done;
}

test('diagnostic failures never escape into delivery', () => {
  assert.doesNotThrow(() =>
    emitDiagnostic(undefined, () => {
      throw new Error('hash failed');
    }),
  );
  assert.doesNotThrow(() =>
    emitDiagnostic(
      () => {
        throw new Error('sink failed');
      },
      () => ({ stage: 'queue' }),
    ),
  );
  const seen: DiagnosticRecord[] = [];
  emitDiagnostic(
    (record) => seen.push(record),
    () => ({ stage: 'queue', ts: 'now' }),
  );
  assert.deepEqual(seen, [{ stage: 'queue', ts: 'now' }]);
});

test('wire ids stay correlatable while other identifiers are hashed', () => {
  const evt = `evt_${'b'.repeat(32)}`;
  const sub = `sub_${'c'.repeat(32)}`;
  assert.equal(wireId(evt), evt);
  assert.equal(wireId(sub), sub);
  const hashed = wireId(TASK);
  assert.match(hashed, /^[0-9a-f]{64}$/);
  assert.equal(hashed, diagnosticId(TASK));
  assert.notEqual(hashed, TASK);
});

test('queue outcomes are bounded, correlated and keep queue-full refusals out of dedup', async () => {
  const deferred = deferredSender();
  const records: DiagnosticRecord[] = [];
  const queues = new DeliveryQueues(deferred.sender, POLICY, (record) => records.push(record));
  const enqueue = (eventId: string, data: Record<string, unknown> = EVENT.data) =>
    queues.enqueue(TARGET, { ...EVENT, data }, eventId, TIMESTAMP);

  enqueue('oversize-event', { private: 'x'.repeat(300_000) });
  for (let index = 0; index < CAPACITY; index += 1) enqueue(`fill-${index}`);
  enqueue('fill-0');
  enqueue(REFUSED);
  await settle(queues, deferred.flush);

  enqueue(REFUSED);
  await settle(queues, deferred.flush);
  enqueue(REFUSED);
  await settle(queues, deferred.flush);
  queues.close();
  enqueue('closed-event');

  const dispositions = records.map((record) => record.disposition);
  for (const expected of ['oversize', 'enqueued', 'duplicate', 'full', 'closed']) {
    assert.ok(dispositions.includes(expected), `missing ${expected}: ${dispositions.join(',')}`);
  }
  assert.equal(deferred.delivered.filter((id) => id === REFUSED).length, 1);
  const refused = records.filter((record) => record.disposition === 'full');
  assert.ok(refused.every((record) => record.eventId === wireId(REFUSED)));
  assert.ok(records.every((record) => typeof record.ts === 'string' && record.ts.length > 0));
  assert.ok(records.every((record) => record.subscriptionId === TARGET.id));
  assert.ok(!JSON.stringify(records).includes(SECRET));
  assert.ok(!JSON.stringify(records).includes(TARGET.url));
});

test('callback failures log every bounded reason category and classify raw transport errors', async () => {
  const reasons: CallbackFailureReason[] = [
    'challenge_failed',
    'timeout',
    'connection_refused',
    'tls_error',
    'http_4xx',
    'http_5xx',
  ];
  for (const reason of reasons) {
    const records: DiagnosticRecord[] = [];
    const queues = new DeliveryQueues(
      async () => {
        throw new CallbackError(reason, 'private detail');
      },
      POLICY,
      (record) => records.push(record),
    );
    queues.enqueue(TARGET, EVENT, 'reason-event', TIMESTAMP);
    await queues.waitForIdle();
    const record = records.find((entry) => entry.stage === 'callback');
    assert.ok(record, `missing record for ${reason}`);
    assert.equal(record.reason, reason);
    assert.equal(record.transport, 'error');
    assert.equal(record.disposition, reason === 'challenge_failed' ? 'drop' : 'retry');
    assert.ok(!JSON.stringify(records).includes('private detail'));
  }

  for (const [error, expected] of [
    [Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), 'timeout'],
    [new Error('opaque'), 'connection_refused'],
  ] as const) {
    const records: DiagnosticRecord[] = [];
    const queues = new DeliveryQueues(
      async () => {
        throw error;
      },
      POLICY,
      (record) => records.push(record),
    );
    queues.enqueue(TARGET, EVENT, 'raw-error', TIMESTAMP);
    await queues.waitForIdle();
    assert.equal(records.find((entry) => entry.stage === 'callback')?.reason, expected);
  }
});

test('retry records carry timestamps and attempt indexes that distinguish attempts', async () => {
  const records: DiagnosticRecord[] = [];
  let attempt = 0;
  const queues = new DeliveryQueues(
    async () => {
      attempt += 1;
      throw new CallbackError('timeout', 'timed out');
    },
    { ...POLICY, attempts: 3, now: () => new Date(Date.UTC(2026, 10, 28, 0, 0, attempt)) },
    (record) => records.push(record),
  );
  queues.enqueue(TARGET, EVENT, `evt_${'d'.repeat(32)}`, TIMESTAMP);
  await queues.waitForIdle();
  const retries = records.filter((record) => record.disposition === 'retry');
  assert.deepEqual(
    retries.map((record) => record.attempt),
    [1, 2, 3],
  );
  const exhausted = records.find((record) => record.disposition === 'exhausted');
  assert.ok(exhausted);
  assert.equal(exhausted.eventId, `evt_${'d'.repeat(32)}`);
  assert.ok(records.every((record) => !Number.isNaN(Date.parse(String(record.ts)))));
});

test('match diagnostics are capped while the suppressed count stays accountable', () => {
  const records: DiagnosticRecord[] = [];
  const matches = new MatchDiagnostics((record) => records.push(record), 2);
  for (let index = 0; index < 5; index += 1) matches.match(() => ({ stage: 'match' }));
  assert.equal(records.length, 2);
  assert.equal(matches.suppressedCount, 3);
  assert.equal(MAX_MATCH_DIAGNOSTICS, 20);
});

test('unreadable event state is reported as one structured, path-free record', () => {
  const dir = tempDir('tf-diagnostics-start-');
  const statePath = path.join(dir, 'events.json');
  writeFileSync(statePath, '{not json');
  const records: DiagnosticRecord[] = [];
  const service = new EventService(bridgeConfig({ eventsStatePath: statePath }), {
    diagnostics: { sink: (record) => records.push(record) },
  });
  try {
    service.start();
    assert.equal(records.length, 1);
    assert.equal(records[0].stage, 'start');
    assert.equal(records[0].disposition, 'state_unreadable');
    assert.ok(!JSON.stringify(records).includes(statePath));
  } finally {
    service.close();
    removeDir(dir);
  }
});

test('a diagnostic hash failure cannot suppress callback delivery', async () => {
  const poisoned = 'target-hash-poison';
  const target = { ...TARGET, id: poisoned };
  const delivered: string[] = [];
  const restore = installHashFailure(poisoned);
  try {
    const queues = new DeliveryQueues(async (request) => {
      delivered.push(String(request.headers['webhook-id']));
      return { status: 200, body: '{}' };
    }, POLICY);
    const eventId = `evt_${'f'.repeat(32)}`;
    queues.enqueue(target, EVENT, eventId, TIMESTAMP);
    await queues.waitForIdle();
    assert.deepEqual(delivered, [eventId]);
  } finally {
    restore();
  }
});

test('a diagnostic hash failure in dispatch cannot reject the event', async () => {
  const dir = tempDir('tf-diagnostics-hash-');
  const statePath = path.join(dir, 'events.json');
  const restore = installHashFailure(TASK);
  const service = new EventService(bridgeConfig({ eventsStatePath: statePath }), {
    diagnostics: { sink: () => {} },
  });
  try {
    service.start();
    await assert.doesNotReject(
      service.ingest({
        type: 'task.state',
        taskId: TASK,
        directory: process.cwd(),
        status: 'done',
        previousStatus: 'running',
        occurredAt: TIMESTAMP,
        sequence: 1,
      }),
    );
  } finally {
    restore();
    service.close();
    removeDir(dir);
  }
});

test('queue diagnostics are bounded across matching subscribers', async () => {
  const records: DiagnosticRecord[] = [];
  const queues = new DeliveryQueues(
    async () => ({ status: 200, body: '{}' }),
    POLICY,
    (record) => records.push(record),
  );
  const eventId = `evt_${'e'.repeat(32)}`;
  const subscribers = MAX_QUEUE_DIAGNOSTICS + 5;
  for (let index = 0; index < subscribers; index += 1) {
    queues.enqueue(
      { ...TARGET, id: `sub_${String(index).padStart(32, '0')}` },
      EVENT,
      eventId,
      TIMESTAMP,
    );
  }
  await queues.waitForIdle();
  const queueRecords = records.filter((record) => record.stage === 'queue');
  assert.equal(queueRecords.length, MAX_QUEUE_DIAGNOSTICS);
  assert.equal(
    records.filter((record) => record.disposition === 'enqueued').length,
    MAX_QUEUE_DIAGNOSTICS,
  );
});
