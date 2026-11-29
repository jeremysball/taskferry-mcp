import {
  CallbackError,
  MAX_EVENT_BYTES,
  parseWebhookSecret,
  signWebhook,
  type CallbackSender,
  reasonForError,
} from './webhook.ts';
import type { DeliveryEvent } from './event-catalog.ts';
import {
  MAX_QUEUE_DIAGNOSTICS,
  emitDiagnostic,
  wireId,
  type DiagnosticSink,
} from './event-diagnostics.ts';
import type { Json } from './daemon.ts';

const MAX_RECENT_EVENT_IDS = 500;
const MAX_PENDING_PER_SUBSCRIPTION = 100;

export type DeliverySubscription = { id: string; url: string; secret: string };
export type RetryPolicy = {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function shouldRetryStatus(status: number) {
  if (status === 408 || status === 425 || status === 429) return true;
  return status >= 500;
}

function isRetryableError(error: unknown) {
  return !(error instanceof CallbackError) || error.reason !== 'challenge_failed';
}

function safeReason(error: unknown) {
  try {
    return reasonForError(error);
  } catch {
    return 'unknown';
  }
}

type AttemptOutcome = 'accepted' | 'drop' | 'retry';
type DeliveryBody = { eventId: string; body: string };

function classifyResponse(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 410 || status === 413) return 'drop';
  return shouldRetryStatus(status) ? 'retry' : 'drop';
}

async function attemptOnce(
  sender: CallbackSender,
  target: DeliverySubscription,
  key: Buffer,
  payload: DeliveryBody,
  context: {
    policy: RetryPolicy;
    attempt: number;
    diagnostics: DiagnosticSink | undefined;
  },
): Promise<AttemptOutcome> {
  const { policy, attempt, diagnostics } = context;
  const signedAt = (policy.now ?? (() => new Date()))();
  const timestamp = Math.floor(signedAt.getTime() / 1000);
  // Built inside each record callback: a hashing failure is a diagnostic failure, not a delivery
  // failure.
  const correlate = () => ({
    stage: 'callback',
    ts: signedAt.toISOString(),
    eventId: wireId(payload.eventId),
    subscriptionId: wireId(target.id),
    attempt,
  });
  try {
    const response = await sender({
      body: payload.body,
      url: target.url,
      timeoutMs: 10_000,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': payload.eventId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signWebhook(key, payload.eventId, timestamp, payload.body),
        'X-MCP-Subscription-Id': target.id,
      },
    });
    const outcome = classifyResponse(response.status);
    emitDiagnostic(diagnostics, () => ({
      ...correlate(),
      transport: 'response',
      status: response.status,
      disposition: outcome,
    }));
    return outcome;
  } catch (error) {
    const outcome = isRetryableError(error) ? 'retry' : 'drop';
    emitDiagnostic(diagnostics, () => ({
      ...correlate(),
      transport: 'error',
      reason: safeReason(error),
      disposition: outcome,
    }));
    return outcome;
  }
}

async function attemptDelivery(
  sender: CallbackSender,
  target: DeliverySubscription,
  eventId: string,
  body: string,
  options: { policy: RetryPolicy; diagnostics?: DiagnosticSink },
): Promise<boolean> {
  const { policy, diagnostics } = options;
  const key = parseWebhookSecret(target.secret);
  if (!key) {
    emitDiagnostic(diagnostics, () => ({
      stage: 'callback',
      ts: (policy.now ?? (() => new Date()))().toISOString(),
      eventId: wireId(eventId),
      subscriptionId: wireId(target.id),
      disposition: 'invalid_secret',
    }));
    return false;
  }
  for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
    const outcome = await attemptOnce(
      sender,
      target,
      key,
      { eventId, body },
      { policy, attempt, diagnostics },
    );
    if (outcome !== 'retry') return outcome === 'accepted';
    if (attempt < policy.attempts) {
      const delay = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
      await (policy.sleep ?? defaultSleep)(delay);
    }
  }
  emitDiagnostic(diagnostics, () => ({
    stage: 'callback',
    ts: (policy.now ?? (() => new Date()))().toISOString(),
    eventId: wireId(eventId),
    subscriptionId: wireId(target.id),
    attempt: policy.attempts,
    disposition: 'exhausted',
  }));
  return false;
}

type QueueState = { tail: Promise<void>; pending: number; seen: Set<string>; order: string[] };

// Per-subscription FIFO with bounded memory: one event in flight, a capped backlog, and a
// capped recent-id window so a repeated event cannot be delivered twice.
export class DeliveryQueues {
  private readonly sender: CallbackSender;
  private readonly policy: RetryPolicy;
  private readonly diagnostics: DiagnosticSink | undefined;
  private readonly queues = new Map<string, QueueState>();
  private closed = false;
  private queueRecordEventId: string | undefined;
  private queueRecordCount = 0;

  constructor(sender: CallbackSender, policy: RetryPolicy, diagnostics?: DiagnosticSink) {
    this.sender = sender;
    this.policy = policy;
    this.diagnostics = diagnostics;
  }

  // Queue records fan out once per matching subscriber, so cap them per event just like match
  // records. Ingest is serialized, meaning enqueues for one event arrive consecutively.
  private logQueue(eventId: string, target: DeliverySubscription, at: Date, disposition: string) {
    if (eventId === this.queueRecordEventId) {
      if (this.queueRecordCount >= MAX_QUEUE_DIAGNOSTICS) return;
      this.queueRecordCount += 1;
    } else {
      this.queueRecordEventId = eventId;
      this.queueRecordCount = 1;
    }
    emitDiagnostic(this.diagnostics, () => ({
      stage: 'queue',
      ts: at.toISOString(),
      eventId: wireId(eventId),
      subscriptionId: wireId(target.id),
      disposition,
    }));
  }

  enqueue(target: DeliverySubscription, event: DeliveryEvent, eventId: string, timestamp: string) {
    const at = (this.policy.now ?? (() => new Date()))();
    const log = (disposition: string) => this.logQueue(eventId, target, at, disposition);
    if (this.closed) {
      log('closed');
      return;
    }
    const state = this.state(target.id);
    if (state.seen.has(eventId)) {
      log('duplicate');
      return;
    }
    // A capacity refusal delivers nothing, so it must not consume the dedup window: recording the
    // id here would suppress a later duplicate frame after the backlog drains.
    if (state.pending >= MAX_PENDING_PER_SUBSCRIPTION) {
      log('full');
      return;
    }
    state.seen.add(eventId);
    state.order.push(eventId);
    if (state.order.length > MAX_RECENT_EVENT_IDS) {
      const expired = state.order.shift();
      if (expired) state.seen.delete(expired);
    }
    const body = JSON.stringify({
      eventId,
      timestamp,
      name: event.name,
      data: event.data as Json,
      cursor: null,
    });
    if (Buffer.byteLength(body) > MAX_EVENT_BYTES) {
      // Existing behavior: an oversize id keeps its dedup slot. Changing that is a semantics
      // decision tracked separately from diagnostics.
      log('oversize');
      return;
    }
    state.pending += 1;
    log('enqueued');
    const run = () =>
      attemptDelivery(this.sender, target, eventId, body, {
        policy: this.policy,
        diagnostics: this.diagnostics,
      });
    state.tail = state.tail.then(run, run).then(
      () => {
        state.pending -= 1;
      },
      () => {
        state.pending -= 1;
        emitDiagnostic(this.diagnostics, () => ({
          stage: 'callback',
          ts: (this.policy.now ?? (() => new Date()))().toISOString(),
          eventId: wireId(eventId),
          subscriptionId: wireId(target.id),
          disposition: 'error',
        }));
      },
    );
  }

  private state(id: string): QueueState {
    const existing = this.queues.get(id);
    if (existing) return existing;
    const created: QueueState = {
      tail: Promise.resolve(),
      pending: 0,
      seen: new Set(),
      order: [],
    };
    this.queues.set(id, created);
    return created;
  }

  async waitForIdle() {
    for (;;) {
      const tails = [...this.queues.values()].filter((state) => state.pending > 0);
      if (tails.length === 0) return;
      await Promise.all(tails.map((state) => state.tail));
    }
  }

  close() {
    this.closed = true;
  }
}
