import { SEND_LIMIT_MS, type SendResult } from './otlp-collector';

/** The request the calling code runs in, on a platform that stops its work when it is answered (a Worker). */
export interface RequestLifetime {
  /** The running request; undefined outside one, and in work that several requests share. */
  current(): object | undefined;
  /** Lets `work` go on after the answer of the running request. */
  keepAlive(work: Promise<unknown>): void;
}

export interface RequestExportQueueOptions {
  /** Names the export in what is printed. */
  name: string;
  request: RequestLifetime;
  /** Sends records, each written out as JSON. */
  send(records: string[]): Promise<SendResult>;
  /** The most records kept, those being sent included. */
  maxRecords: number;
  /** A request with this many records doesn't wait for more. */
  batchSize: number;
  /** The longest a request that keeps recording waits before it sends. */
  maxWaitMs: number;
}

/** What a running request recorded and sends itself, as long as it is open. It holds no reference to the request. */
interface RequestBatch {
  records: number;
  startedAt: number;
  isOpen: boolean;
}

interface QueuedRecord {
  json: string;
  /** Undefined when any request may send it. */
  batch?: RequestBatch;
}

interface ExportAttempt {
  records: number;
  characters: number;
  /** A request that is cut off never says that its export ended. */
  until: number;
}

const QUIET_MS = 100;
const RETRY_PAUSE_MS = 5_000;
/** The most characters kept for a collector, those being sent included. */
export const MAX_KEPT_CHARACTERS = 8_000_000;

export function reportDropped(name: string, maxRecords: number, dropped: number): void {
  const limits = `${maxRecords} entries or ${MAX_KEPT_CHARACTERS} characters`;
  console.error(`[${name}] More than ${limits} waited for the collector: ${dropped} entries dropped`);
}

/**
 * Records that each request of a Worker sends itself: once it recorded nothing more for a moment, which is after its
 * last record, and without its client waiting. A Worker has no timer that outlives a request, and one request cannot
 * wait for what another one sends. Records of no request, and those the collector is to get again, go with a later one.
 */
export class RequestExportQueue {
  private queued: QueuedRecord[] = [];
  private characters = 0;
  private readonly openBatches = new WeakMap<object, RequestBatch>();
  private readonly attempts = new Set<ExportAttempt>();
  private retryAt = 0;
  private dropped = 0;

  constructor(private readonly options: RequestExportQueueOptions) {}

  add(json: string): void {
    if (json.length > MAX_KEPT_CHARACTERS - this.underWay().characters) {
      this.dropped++;
      return;
    }
    const request = this.options.request.current();
    const open = request && this.openBatches.get(request);
    const batch = open ?? (request && { records: 0, startedAt: Date.now(), isOpen: true });
    this.queued.push({ json, batch });
    this.characters += json.length;
    this.dropOldest();
    if (!request || !batch) return;

    batch.records++;
    if (open) return;
    this.openBatches.set(request, batch);
    this.options.request.keepAlive(this.sendWhenQuiet(request, batch));
  }

  /** Sends every waiting record, those of running requests included. */
  flush(): Promise<void> {
    return this.send(this.queued.splice(0));
  }

  private async send(records: QueuedRecord[]): Promise<void> {
    this.characters = charactersOf(this.queued);
    if (records.length === 0) return this.reportDropped();

    const characters = charactersOf(records);
    const attempt = { records: records.length, characters, until: Date.now() + SEND_LIMIT_MS };
    this.attempts.add(attempt);
    const { done, retryAfterMs } = await this.options.send(records.map(({ json }) => json));
    this.attempts.delete(attempt);
    if (retryAfterMs !== undefined) {
      this.retryAt = Math.max(this.retryAt, Date.now() + Math.max(retryAfterMs, RETRY_PAUSE_MS));
    }

    const kept = records.slice(done).map(({ json }) => ({ json }));
    this.queued = [...kept, ...this.queued];
    this.characters += charactersOf(kept);
    this.dropOldest();
    this.reportDropped();
  }

  private reportDropped(): void {
    if (this.dropped === 0) return;
    reportDropped(this.options.name, this.options.maxRecords, this.dropped);
    this.dropped = 0;
  }

  /** Whether a running request sends the record itself. One that was cut off never closes its batch. */
  private isSentByItsRequest({ batch }: QueuedRecord): boolean {
    return batch !== undefined && batch.isOpen && Date.now() - batch.startedAt <= this.options.maxWaitMs + QUIET_MS;
  }

  private underWay(): { records: number; characters: number } {
    const total = { records: 0, characters: 0 };
    for (const attempt of this.attempts) {
      if (attempt.until < Date.now()) this.attempts.delete(attempt);
      else {
        total.records += attempt.records;
        total.characters += attempt.characters;
      }
    }
    return total;
  }

  private dropOldest(): void {
    const underWay = this.underWay();
    let records = this.queued.length + underWay.records;
    let characters = this.characters + underWay.characters;
    let dropped = 0;
    while (dropped < this.queued.length && (records > this.options.maxRecords || characters > MAX_KEPT_CHARACTERS)) {
      const { length } = this.queued[dropped++].json;
      records--;
      characters -= length;
      this.characters -= length;
    }
    if (dropped > 0) this.queued.splice(0, dropped);
    this.dropped += dropped;
  }

  private async sendWhenQuiet(request: object, batch: RequestBatch): Promise<void> {
    const { batchSize, maxWaitMs } = this.options;
    let seen: number;
    do {
      seen = batch.records;
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    } while (batch.records !== seen && batch.records < batchSize && Date.now() - batch.startedAt < maxWaitMs);
    this.openBatches.delete(request);
    batch.isOpen = false;
    if (Date.now() < this.retryAt) return;

    // In one pass: a record would be in neither list if the clock went on between two
    const records: QueuedRecord[] = [];
    const kept: QueuedRecord[] = [];
    for (const record of this.queued) (this.isSentByItsRequest(record) ? kept : records).push(record);
    this.queued = kept;
    await this.send(records);
  }
}

function charactersOf(records: QueuedRecord[]): number {
  return records.reduce((total, { json }) => total + json.length, 0);
}
