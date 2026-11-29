import { createHash } from 'node:crypto';

// Event diagnostics are best-effort operational records. They carry opaque ids, bounded
// categories, timestamps and attempt numbers only: never a payload, URL, secret, raw error text,
// or raw task id. A failing record builder or sink must never affect event delivery.

export type DiagnosticRecord = Record<string, string | number>;
export type DiagnosticSink = (record: DiagnosticRecord) => void;

export type EventDiagnosticsOptions = {
  sink?: DiagnosticSink;
  // Per-event cap on per-subscription match records. The summary record always reports the full
  // counts, so a large subscription fan-out cannot amplify synchronous writes on the serialized
  // ingest path.
  maxMatchRecords?: number;
};

export const MAX_MATCH_DIAGNOSTICS = 20;
export const MAX_QUEUE_DIAGNOSTICS = 20;

export const consoleDiagnosticSink: DiagnosticSink = (record) => {
  console.error(JSON.stringify({ event: 'mcp.events', ...record }));
};

const WIRE_ID = /^(?:evt|sub)_[0-9a-f]{32}$/;

// Event ids (`evt_...`) and subscription ids (`sub_...`) are already opaque wire ids and are what
// a receiver reports back; anything else (a task id, a path) is hashed before it reaches a log.
export function wireId(value: string) {
  return WIRE_ID.test(value) ? value : diagnosticId(value);
}

export function diagnosticId(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function emitDiagnostic(sink: DiagnosticSink | undefined, record: () => DiagnosticRecord) {
  try {
    (sink ?? consoleDiagnosticSink)(record());
  } catch {
    // Diagnostics must not affect event delivery.
  }
}

export function matchRecordLimit(value: number | undefined) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : MAX_MATCH_DIAGNOSTICS;
}

// Emits at most `limit` match records per event and accounts for the rest in the summary.
export class MatchDiagnostics {
  private readonly sink: DiagnosticSink | undefined;
  private readonly limit: number;
  private emitted = 0;
  private suppressed = 0;

  constructor(sink: DiagnosticSink | undefined, limit: number) {
    this.sink = sink;
    this.limit = limit;
  }

  match(record: () => DiagnosticRecord) {
    if (this.emitted >= this.limit) {
      this.suppressed += 1;
      return;
    }
    this.emitted += 1;
    emitDiagnostic(this.sink, record);
  }

  get suppressedCount() {
    return this.suppressed;
  }
}
