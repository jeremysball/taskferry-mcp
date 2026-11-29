import test from 'node:test';
import assert from 'node:assert/strict';
import { DeliveryQueues } from '../src/event-delivery.ts';
import type { DeliveryEvent } from '../src/event-catalog.ts';
import type { CallbackRequest, CallbackResponse } from '../src/webhook.ts';

const SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
const TARGET = { id: 'sub-queue', url: 'https://hooks.example.com/mcp-events', secret: SECRET };
const EVENT: DeliveryEvent = { name: 'task.completed', data: { taskId: 'task-a', status: 'done' } };
// Mirrors MAX_PENDING_PER_SUBSCRIPTION in src/event-delivery.ts.
const CAPACITY = 100;
const REFUSED = 'after-full';

function deferredSender() {
  const delivered: string[] = [];
  let waiting: Array<(response: CallbackResponse) => void> = [];
  const sender = (request: CallbackRequest) => {
    delivered.push(String(request.headers['webhook-id']));
    return new Promise<CallbackResponse>((resolve) => {
      waiting.push(resolve);
    });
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

test('a queue-full rejection does not consume the dedup window', async () => {
  const deferred = deferredSender();
  const queues = new DeliveryQueues(deferred.sender, {
    attempts: 1,
    baseDelayMs: 1,
    maxDelayMs: 1,
  });
  const enqueue = (eventId: string) =>
    queues.enqueue(TARGET, EVENT, eventId, '2026-11-28T00:00:00Z');

  for (let index = 0; index < CAPACITY; index += 1) enqueue(`fill-${index}`);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(deferred.delivered.length, 1, 'capacity admits exactly one in-flight delivery');

  // The queue is full, so this event is refused before it can be sent.
  enqueue(REFUSED);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(deferred.delivered.includes(REFUSED), false, 'refused while full');
  assert.equal(deferred.delivered.length, 1, 'refusal does not exceed the capacity bound');

  await settle(queues, deferred.flush);
  assert.equal(deferred.delivered.length, CAPACITY, 'the backlog drains');

  // Capacity is free now, so the same event must be accepted and delivered exactly once.
  enqueue(REFUSED);
  await settle(queues, deferred.flush);
  assert.equal(
    deferred.delivered.filter((id) => id === REFUSED).length,
    1,
    'a refused event is delivered once capacity frees',
  );

  // Legitimate repeats of an admitted event are still deduplicated.
  enqueue(REFUSED);
  await settle(queues, deferred.flush);
  assert.equal(
    deferred.delivered.filter((id) => id === REFUSED).length,
    1,
    'duplicates of an admitted event stay suppressed',
  );
});
