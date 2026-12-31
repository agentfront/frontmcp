/**
 * The client's side of the tasks extension (`io.modelcontextprotocol/tasks`): reads the handle a `tools/call` answers
 * with, waits for its end, and answers its questions once each.
 */
import { canonicalJson } from '@frontmcp/utils';

import { McpStatelessError } from './mcp-stateless.error';

const TASK_STATUSES = ['working', 'input_required', 'completed', 'failed', 'cancelled'] as const;
export type RemoteTaskStatus = (typeof TASK_STATUSES)[number];

/** The state of a task as its server tells it. */
export interface RemoteTaskState {
  readonly taskId: string;
  readonly status: RemoteTaskStatus;
  readonly statusMessage?: string;
  /** Milliseconds from its creation that the server keeps the task, `null` for no limit. */
  readonly ttlMs?: number | null;
  readonly pollIntervalMs?: number;
  readonly createdAt?: string;
  readonly lastUpdatedAt?: string;
}

/** What to save to take a task up again, in this process or another one. It holds no credentials. */
export interface RemoteTaskReference {
  readonly v: 1;
  readonly taskId: string;
  /** The origin of the server that has the task. */
  readonly server: string;
}

/** A question of the server: an `inputRequests` entry. */
export interface InputRequest {
  method: string;
  params?: Record<string, unknown>;
}

export interface RemoteTaskWaitOptions {
  /** The longest wait in milliseconds; the client's `maxTaskWaitMs` when not set. The task goes on after it. */
  maxWaitMs?: number;
  /** Ends the wait. It does not cancel the task: that is `cancel()`. */
  signal?: AbortSignal;
  /** Called with each state the server tells. */
  onState?: (state: RemoteTaskState) => void;
  /** Hear of the task's changes over `subscriptions/listen`, with fewer polls where the server grants it. */
  listen?: boolean;
}

/** The task ended with a JSON-RPC error, whose code and data these are. */
export class RemoteTaskFailedError extends McpStatelessError {
  constructor(
    readonly task: RemoteTaskReference,
    error: { code: number; message: string; data?: unknown },
  ) {
    super(error.code, error.message, error.data);
    this.name = 'RemoteTaskFailedError';
  }
}

/** The task was cancelled. */
export class RemoteTaskCancelledError extends McpStatelessError {
  constructor(readonly task: RemoteTaskReference) {
    super(-32603, `Task ${task.taskId} was cancelled`);
    this.name = 'RemoteTaskCancelledError';
  }
}

/** The wait ended before the task did. `task` is what `resumeTask()` takes to go on. */
export class RemoteTaskWaitError extends McpStatelessError {
  constructor(
    readonly task: RemoteTaskReference,
    message: string,
    cause?: unknown,
  ) {
    super(-32603, message);
    this.name = 'RemoteTaskWaitError';
    if (cause !== undefined) this.cause = cause;
  }
}

/** The server's answer about a task is none the tasks extension allows. */
export class RemoteTaskProtocolError extends McpStatelessError {
  constructor(message: string) {
    super(-32603, message);
    this.name = 'RemoteTaskProtocolError';
  }
}

/** The requests a task needs of the client that holds it. */
export interface TaskTransport {
  readonly server: string;
  send(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** Answers one question; `undefined` when nobody here can. */
  answer(request: InputRequest): Promise<Record<string, unknown>> | undefined;
  /** Hears of the task until `signal` fires. Resolves once the server grants it, to what ends with the stream. */
  listen(
    taskId: string,
    onState: (state: Record<string, unknown>) => void,
    signal: AbortSignal,
  ): Promise<{ closed: Promise<void> }>;
}

/** The shortest wait between two `tasks/get` polls, whatever `pollIntervalMs` the server states. */
const MIN_POLL_INTERVAL_MS = 100;
const DEFAULT_POLL_INTERVAL_MS = 250;
/** The time to live of a task whose server states none. */
const DEFAULT_TTL_MS = 60_000;
/** The pause between polls while the server tells of each change. */
const LISTENING_POLL_INTERVAL_MS = 15_000;
/** The longest delay that a timer keeps. */
const MAX_TIMER_MS = 2_147_483_647;
/** The answers in a row that no task may have, after which the wait ends. */
const MAX_INVALID_ANSWERS = 5;
/** The longest pause that grows while the server gives no answer. */
const MAX_BACKOFF_MS = 15_000;
/** The time kept for the last poll of a wait, so that a result that is there by then is taken. */
const LAST_POLL_MS = 1_000;
/** How long a server may give no answer when nothing else limits the wait. */
const MAX_SILENCE_MS = 5 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWholeNumber(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/** Reads the fields every state of a task has. */
function readTaskState(value: Record<string, unknown>): RemoteTaskState {
  const { taskId, status, ttlMs, pollIntervalMs, createdAt, lastUpdatedAt, statusMessage } = value;
  const problem =
    typeof taskId !== 'string' || taskId.length === 0
      ? 'it has no taskId'
      : !TASK_STATUSES.includes(status as RemoteTaskStatus)
        ? 'its status is none of a task'
        : ttlMs !== undefined && ttlMs !== null && !isWholeNumber(ttlMs)
          ? 'its ttlMs is no whole number'
          : pollIntervalMs !== undefined && !isWholeNumber(pollIntervalMs)
            ? 'its pollIntervalMs is no whole number'
            : [createdAt, lastUpdatedAt].some((at) => at !== undefined && Number.isNaN(Date.parse(String(at))))
              ? 'its createdAt or lastUpdatedAt is no date'
              : undefined;
  if (problem) throw new RemoteTaskProtocolError(`The server answered with an invalid task: ${problem}`);
  return {
    taskId: taskId as string,
    status: status as RemoteTaskStatus,
    ttlMs: ttlMs as number | null | undefined,
    pollIntervalMs: pollIntervalMs as number | undefined,
    createdAt: createdAt as string | undefined,
    lastUpdatedAt: lastUpdatedAt as string | undefined,
    ...(typeof statusMessage === 'string' && { statusMessage }),
  };
}

/** The task a `resultType: "task"` result starts. */
export function readTaskHandle(result: Record<string, unknown>): Record<string, unknown> & RemoteTaskState {
  // FrontMCP servers before 2.0.0 nest the task; this reading goes with 2.1
  const nested = isRecord(result['task']) ? result['task'] : undefined;
  if (nested && result['taskId'] !== undefined && result['taskId'] !== nested['taskId']) {
    throw new RemoteTaskProtocolError('The server answered with two different tasks');
  }
  const handle = nested ?? result;
  return { ...handle, ...readTaskState(handle) };
}

/** A state of `taskId` with what its status promises: a result, an error or questions. */
function readDetailedState(value: Record<string, unknown>, taskId: string): Record<string, unknown> & RemoteTaskState {
  const kind = value['resultType'];
  if (kind !== undefined && kind !== 'complete') {
    throw new RemoteTaskProtocolError('The server answered tasks/get with another kind of result');
  }
  const state = readTaskState(value);
  if (state.taskId !== taskId) throw new RemoteTaskProtocolError('The server answered with the state of another task');
  if (!hasDetails(state.status, value)) {
    throw new RemoteTaskProtocolError(`The server calls the task ${state.status} and leaves out what belongs to it`);
  }
  return { ...value, ...state };
}

function hasDetails(status: RemoteTaskStatus, value: Record<string, unknown>): boolean {
  if (status === 'completed') return isRecord(value['result']);
  if (status === 'failed') return isRecord(value['error']);
  if (status === 'input_required') return isRecord(value['inputRequests']);
  return true;
}

/** A request about a task that got no answer, or one that says "later": it is worth sending again. */
class UnansweredRequest extends Error {
  constructor(
    cause: unknown,
    readonly retryAfterMs = 0,
  ) {
    super('The server gave no answer', { cause });
  }
}

/** `request`, whose failure without an answer to the question is an {@link UnansweredRequest}. */
async function answered<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    const http = error instanceof McpStatelessError ? error.http : undefined;
    const status = http?.status;
    const isRefusal =
      status === undefined ? error instanceof McpStatelessError : status < 500 && ![408, 425, 429].includes(status);
    if (isRefusal) throw error;
    throw new UnansweredRequest(error, http?.retryAfterMs);
  }
}

interface AnswerToQuestion {
  question: string;
  answer: Promise<Record<string, unknown>>;
  sent: boolean;
}

/** A task that a server runs for this client. */
export class RemoteTask {
  readonly reference: RemoteTaskReference;
  /** The questions of the task by key, with the answer each gets: a key is asked once, also over several waits. */
  private readonly answered = new Map<string, AnswerToQuestion>();
  /** The state the server told last, with what belongs to it. */
  private latest: (Record<string, unknown> & RemoteTaskState) | undefined;
  /** When this client heard of the task, moved back by the age it had at its server. */
  private readonly bornAt: number;

  constructor(
    private readonly transport: TaskTransport,
    start: { taskId: string } | (Record<string, unknown> & RemoteTaskState),
    private readonly defaultMaxWaitMs?: number,
  ) {
    this.reference = Object.freeze({ v: 1, taskId: start.taskId, server: transport.server });
    if ('status' in start) this.latest = start;
    const { createdAt, lastUpdatedAt } = this.latest ?? {};
    const age = createdAt && lastUpdatedAt ? Date.parse(lastUpdatedAt) - Date.parse(createdAt) : 0;
    this.bornAt = Date.now() - Math.max(age, 0);
  }

  /** The state of the task now, with its `result`, `error` or `inputRequests`. */
  async get(signal?: AbortSignal): Promise<Record<string, unknown> & RemoteTaskState> {
    const { taskId } = this.reference;
    return this.remember(readDetailedState(await this.transport.send('tasks/get', { taskId }, signal), taskId));
  }

  /** Keeps `state` as the latest; what it leaves out of the times to keep to stays as the server stated it before. */
  private remember(state: Record<string, unknown> & RemoteTaskState): Record<string, unknown> & RemoteTaskState {
    const { ttlMs = this.latest?.ttlMs, pollIntervalMs = this.latest?.pollIntervalMs } = state;
    return (this.latest = { ...state, ttlMs, pollIntervalMs });
  }

  /** Sends answers to the questions of the task, by their keys. */
  async update(inputResponses: Record<string, Record<string, unknown>>, signal?: AbortSignal): Promise<void> {
    await this.transport.send('tasks/update', { taskId: this.reference.taskId, inputResponses }, signal);
  }

  /** Asks the server to stop the task, which it need not do: `wait()` tells how the task ended. */
  async cancel(): Promise<void> {
    await this.transport.send('tasks/cancel', { taskId: this.reference.taskId });
  }

  /** Waits for the end of the task, answers its questions along the way, and returns its result. */
  async wait(options: RemoteTaskWaitOptions = {}): Promise<Record<string, unknown>> {
    const news = new NewsOfTask();
    if (options.listen) void this.listen(news);
    try {
      return await this.waitWith(news, options);
    } finally {
      news.end();
    }
  }

  private async waitWith(news: NewsOfTask, options: RemoteTaskWaitOptions): Promise<Record<string, unknown>> {
    const { signal, onState } = options;
    const startedAt = Date.now();
    const lastMoment = startedAt + (options.maxWaitMs ?? this.defaultMaxWaitMs ?? Number.POSITIVE_INFINITY);
    let state = this.latest && hasDetails(this.latest.status, this.latest) ? this.latest : undefined;
    let invalidAnswers = 0;
    let isLastPollMade = false;
    let silence: { since: number; polls: number; error: UnansweredRequest } | undefined;

    const endOfWait = () =>
      silence ? this.lostTouch(silence.error) : this.waitedTooLong(this.deadline(lastMoment) - startedAt);
    const timeLeft = () => {
      const deadline = this.deadline(lastMoment);
      const left = Math.min(deadline, silence ? silence.since + this.silenceAllowed(deadline) : deadline) - Date.now();
      if (left <= 0) throw endOfWait();
      return left;
    };
    /** Sends a request about the task, which the end of the wait ends too. */
    const ask = async <T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const ending = new AbortController();
      const left = timeLeft();
      const timer = left <= MAX_TIMER_MS ? setTimeout(() => ending.abort(), left) : undefined;
      try {
        const answer = await answered(request(signal ? AbortSignal.any([signal, ending.signal]) : ending.signal));
        if (!ending.signal.aborted) return answer;
      } catch (error) {
        if (!ending.signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
      }
      throw endOfWait();
    };

    for (;;) {
      this.throwIfAborted(signal);
      try {
        state ??= await ask((ending) => this.get(ending));
        onState?.(state);
        const result = this.outcomeOf(state);
        if (result) return result;
        if (state.status === 'input_required') {
          await this.answerQuestions(state, this.deadline(lastMoment), signal, (answers) =>
            ask((ending) => this.update(answers, ending)),
          );
        }
        invalidAnswers = 0;
        silence = undefined;
      } catch (error) {
        this.throwIfAborted(signal);
        if (error instanceof UnansweredRequest) {
          silence = { since: silence?.since ?? Date.now(), polls: (silence?.polls ?? 0) + 1, error };
        } else if (!(error instanceof RemoteTaskProtocolError) || ++invalidAnswers === MAX_INVALID_ANSWERS) {
          throw error;
        } else {
          silence = undefined;
        }
      }

      const left = timeLeft();
      const interval = Math.max(MIN_POLL_INTERVAL_MS, this.latest?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      let pause = news.isLive && invalidAnswers === 0 ? Math.max(interval, LISTENING_POLL_INTERVAL_MS) : interval;
      if (silence) {
        const backoff = Math.min(interval * 2 ** silence.polls, MAX_BACKOFF_MS);
        pause = Math.max(interval, backoff, silence.error.retryAfterMs);
      }
      if (pause < left) {
        isLastPollMade = false;
      } else {
        pause = isLastPollMade ? left : Math.max(left - LAST_POLL_MS, left / 2);
        isLastPollMade = true;
      }
      const told = await news.next(Math.min(pause, MAX_TIMER_MS), signal);
      state = told && this.readNews(told);
    }
  }

  /** The result of a completed task; `undefined` while it goes on. Throws for one that failed or was cancelled. */
  private outcomeOf(state: Record<string, unknown> & RemoteTaskState): Record<string, unknown> | undefined {
    if (state.status === 'completed') return state['result'] as Record<string, unknown>;
    if (state.status === 'failed') throw this.failureOf(state);
    if (state.status === 'cancelled') throw new RemoteTaskCancelledError(this.reference);
    return undefined;
  }

  /** `lastMoment`, or the end of the task's time to live when that comes first. */
  private deadline(lastMoment: number): number {
    if (!this.latest) return lastMoment;
    const { ttlMs = DEFAULT_TTL_MS } = this.latest;
    return ttlMs === null ? lastMoment : Math.min(lastMoment, this.bornAt + ttlMs);
  }

  private async listen(news: NewsOfTask): Promise<void> {
    try {
      const { closed } = await this.transport.listen(this.reference.taskId, (state) => news.tell(state), news.signal);
      news.setLive(true);
      await closed;
    } catch {
      // Not granted, or cut off: the polls go on as they are
    }
    news.setLive(false);
  }

  /** A state told over the stream; one that is invalid, or older than what is known, is worth a poll and no more. */
  private readNews(told: Record<string, unknown>): (Record<string, unknown> & RemoteTaskState) | undefined {
    try {
      const state = readDetailedState({ ...told, resultType: undefined }, this.reference.taskId);
      const { lastUpdatedAt } = this.latest ?? {};
      if (lastUpdatedAt && state.lastUpdatedAt && Date.parse(state.lastUpdatedAt) < Date.parse(lastUpdatedAt)) {
        return undefined;
      }
      return this.remember(state);
    } catch {
      return undefined;
    }
  }

  /** Asks the handlers the questions that are new, and sends each answer until the server took it once. */
  private async answerQuestions(
    state: Record<string, unknown>,
    deadline: number,
    signal: AbortSignal | undefined,
    send: (answers: Record<string, Record<string, unknown>>) => Promise<void>,
  ): Promise<void> {
    const inputRequests = state['inputRequests'] as Record<string, unknown>;
    const unanswerable: string[] = [];
    const open: Array<{ key: string; entry: AnswerToQuestion; answer: Record<string, unknown> }> = [];
    for (const [key, request] of Object.entries(inputRequests)) {
      if (!isRecord(request) || typeof request['method'] !== 'string') {
        throw new RemoteTaskProtocolError('The server asks for input without saying what for');
      }
      const question = canonicalJson(request);
      const entry = this.answered.get(key) ?? this.ask(key, question, request as unknown as InputRequest);
      if (!entry) {
        unanswerable.push(request['method']);
        continue;
      }
      if (entry.question !== question) {
        throw new RemoteTaskProtocolError('The server asks another question under a key it used before');
      }
      if (!entry.sent) open.push({ key, entry, answer: await this.within(entry.answer, deadline, signal) });
    }

    if (open.length > 0) {
      await send(Object.fromEntries(open.map(({ key, answer }) => [key, answer])));
      for (const { entry } of open) entry.sent = true;
    }
    if (unanswerable.length > 0) {
      const { taskId } = this.reference;
      const asked = unanswerable.join(', ');
      throw new RemoteTaskWaitError(
        this.reference,
        `Task ${taskId} asks for input (${asked}) that nobody here handles`,
      );
    }
  }

  /** Asks a handler, and keeps its answer for later waits before it is there. One that fails is asked again then. */
  private ask(key: string, question: string, request: InputRequest): AnswerToQuestion | undefined {
    const answer = this.transport.answer(request);
    if (!answer) return undefined;
    const entry = { question, answer, sent: false };
    this.answered.set(key, entry);
    answer.catch(() => this.answered.delete(key));
    return entry;
  }

  /** `answer`, given up at `deadline` or once the caller gives up; a person may take longer than the wait. */
  private async within<T>(answer: Promise<T>, deadline: number, signal: AbortSignal | undefined): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let giveUp: (() => void) | undefined;
    const startedAt = Date.now();
    const ended = new Promise<never>((_, reject) => {
      const left = deadline - startedAt;
      if (left < MAX_TIMER_MS) timer = setTimeout(() => reject(this.waitedTooLong(left)), Math.max(left, 0));
      giveUp = () => reject(this.givenUp());
      if (signal?.aborted) giveUp();
      signal?.addEventListener('abort', giveUp, { once: true });
    });
    try {
      return await Promise.race([answer, ended]);
    } finally {
      clearTimeout(timer);
      if (giveUp) signal?.removeEventListener('abort', giveUp);
    }
  }

  private failureOf(state: Record<string, unknown>): RemoteTaskFailedError {
    const { code, message, data } = state['error'] as Record<string, unknown>;
    return new RemoteTaskFailedError(this.reference, {
      code: typeof code === 'number' ? code : -32603,
      message: typeof message === 'string' ? message : 'Task failed',
      data,
    });
  }

  /** Only a wait without an end of its own is ended by the silence of the server. */
  private silenceAllowed(deadline: number): number {
    return deadline === Number.POSITIVE_INFINITY ? MAX_SILENCE_MS : Number.POSITIVE_INFINITY;
  }

  private lostTouch(error: UnansweredRequest): RemoteTaskWaitError {
    const { taskId } = this.reference;
    return new RemoteTaskWaitError(this.reference, `The server no longer tells how task ${taskId} is`, error.cause);
  }

  private waitedTooLong(waitedMs: number): RemoteTaskWaitError {
    const { taskId } = this.reference;
    return new RemoteTaskWaitError(this.reference, `Task ${taskId} did not settle within ${Math.max(waitedMs, 0)}ms`);
  }

  private givenUp(): RemoteTaskWaitError {
    return new RemoteTaskWaitError(this.reference, `The wait for task ${this.reference.taskId} was given up`);
  }

  private throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw this.givenUp();
  }
}

/** What the server tells of a task between two polls: the latest state counts, and wakes the wait. */
class NewsOfTask {
  /** Whether the server tells of each change, so few polls are needed. */
  isLive = false;
  private readonly ending = new AbortController();
  private told: Record<string, unknown> | undefined;
  private wake: (() => void) | undefined;

  /** Fires when nobody waits for news any more. */
  get signal(): AbortSignal {
    return this.ending.signal;
  }

  tell(state: Record<string, unknown>): void {
    this.told = state;
    this.wake?.();
  }

  /** A change between two polls can be missed while this changes, so the next poll is due. */
  setLive(isLive: boolean): void {
    if (this.isLive === isLive) return;
    this.isLive = isLive;
    this.wake?.();
  }

  end(): void {
    this.ending.abort();
    this.wake?.();
  }

  /** The next state told within `ms`; `undefined` when it is time to poll. */
  async next(ms: number, signal: AbortSignal | undefined): Promise<Record<string, unknown> | undefined> {
    if (!this.told) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;
      await new Promise<void>((resolve) => {
        this.wake = wake = resolve;
        timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', wake, { once: true });
      });
      clearTimeout(timer);
      if (wake) signal?.removeEventListener('abort', wake);
      this.wake = undefined;
    }
    const { told } = this;
    this.told = undefined;
    return told;
  }
}
