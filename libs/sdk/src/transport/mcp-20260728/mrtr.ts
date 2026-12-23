/**
 * Multi Round-Trip Requests (MRTR) — protocol 2026-07-28, SEP-2322.
 *
 * ## How a round trip works
 *
 * 1. The tool calls `this.elicit(...)` / `this.sample(...)` / `this.listRoots()`.
 *    No response is recorded for that call yet, so the exchange records the
 *    pending request and throws {@link InputRequiredSignal}.
 * 2. The dispatcher turns the signal into an `InputRequiredResult`
 *    (`resultType: "input_required"`) carrying `inputRequests` and an opaque,
 *    integrity-protected `requestState`.
 * 3. The client gathers the input and re-issues the SAME request (with a NEW
 *    JSON-RPC id) carrying `inputResponses` + the echoed `requestState`.
 * 4. The entry runs again from the top. This time each call finds a recorded
 *    answer and returns it inline, so execution proceeds.
 *
 * Entries are therefore replayed, not resumed — which is why keys are derived
 * from the call ORDER (`elicit-1`, `sampling-1`, `roots-1`, …) rather than
 * randomly: the second run must line its calls up with the first run's answers.
 * A question is sent with a digest of it in the `requestState`: one that changed since is asked again, under a key of
 * its own (`elicitation-1.1`), which no answer to the earlier one has.
 * Code that runs several calls in one request keys each call's requests in a
 * scope of its own (`runInInputScope`), so parallel calls never swap answers.
 *
 * `requestState` accumulates every answer gathered so far, so a multi-step tool
 * converges even if the client only echoes the most recent `inputResponses`.
 * It is signed and bound to the caller and the originating request — see
 * {@link ./request-state}.
 */
import { UPLOAD_REQUIRED_RESULT_TYPE, type InputRequests, type InputResponses } from '@frontmcp/protocol';

import { getInputScope } from '../../context/input-scope';
import { type ElicitStatus } from '../../elicitation';
import { questionDigest } from '../../elicitation/helpers/question-digest';
import {
  InputRequiredSignal,
  InvalidInputError,
  MissingClientCapabilityError,
  type UploadRequiredSignal,
} from '../../errors';
import {
  claimedValuesIn,
  encodeRequestState,
  type RequestStateBinding,
  type RequestStateDecodeFailure,
} from './request-state';

/** Requests the client may be asked to fulfil, and the capability each needs. */
const CAPABILITY_FOR_KIND = {
  elicitation: { capability: 'elicitation', required: { elicitation: { form: {} } } },
  sampling: { capability: 'sampling', required: { sampling: {} } },
  roots: { capability: 'roots', required: { roots: {} } },
} as const;

export type MrtrRequestKind = keyof typeof CAPABILITY_FOR_KIND;

/** The requests of each kind counted per input scope (`''` outside one), which keys them (`elicitation-2`). */
export type InputCounts = Record<string, Record<MrtrRequestKind, number>>;

/** The names under which a `requestState` carries the digest of each question, with how often it changed. */
const QUESTION_PREFIX = 'question:';

/** The name under which a `requestState` carries in how many rounds of the call a question changed. */
const CHANGED_ROUNDS = 'question-changes';

/** Shape recorded for a pending elicitation before it becomes an input request. */
export interface PendingElicitation {
  message: string;
  requestedSchema: Record<string, unknown>;
  mode?: 'form' | 'url';
  url?: string;
  elicitationId?: string;
}

/** Parameters for a `sampling/createMessage` input request. */
export interface PendingSampling {
  messages: unknown[];
  maxTokens: number;
  systemPrompt?: string;
  modelPreferences?: Record<string, unknown>;
  temperature?: number;
  stopSequences?: string[];
  includeContext?: 'none' | 'thisServer' | 'allServers';
  metadata?: Record<string, unknown>;
}

/** The client's answer to a `sampling/createMessage` request. */
export interface SamplingAnswer {
  role: string;
  content: unknown;
  model?: string;
  stopReason?: string;
}

/** The client's answer to a `roots/list` request. */
export interface RootsAnswer {
  roots: Array<{ uri: string; name?: string }>;
}

/**
 * Translate the wire-format elicitation answer to the SDK's internal shape.
 *
 * The MCP schema names the field `action`; FrontMCP's `ElicitResult` names it
 * `status`. Both spellings are accepted so a client that mirrors either one is
 * understood.
 */
const ELICIT_ACTIONS: readonly unknown[] = ['accept', 'decline', 'cancel'];

function toElicitResult(response: Record<string, unknown>): { status: ElicitStatus; content?: unknown } {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    throw new InvalidInputError('The elicitation answer must be an object');
  }
  const action = 'action' in response ? response['action'] : response['status'];
  if (action !== undefined && !ELICIT_ACTIONS.includes(action)) {
    throw new InvalidInputError('Unknown elicitation action');
  }
  return {
    status: (action as ElicitStatus | undefined) ?? 'cancel',
    ...(response['content'] === undefined ? {} : { content: response['content'] }),
  };
}

/** How long an answer that asks the client for something waits for the calls at work beside the one that asked. */
export const SETTLE_LIMIT_MS = 30_000;

/**
 * Per-request bookkeeping for one MRTR exchange.
 *
 * Lives on the `FrontMcpContext` for the duration of a single dispatch, so
 * `elicit()` / `sample()` / `listRoots()` deep inside an entry can reach it
 * without threading it through every flow stage.
 */
export class MrtrExchange {
  /** Answers already supplied by the client, keyed by input-request key. */
  private readonly responses: InputResponses;

  /** Requests raised during THIS run that the client still has to answer. */
  private readonly pending: InputRequests = {};

  /** Per-scope, per-kind call counters, used to derive stable keys across a replay. */
  private readonly counters = new Map<string, Record<MrtrRequestKind, number>>();

  /** Values carried over from the previous round's verified `requestState`. */
  private readonly carriedValues: Record<string, string>;

  /** Values this round carries to the retry in its `requestState`. */
  private readonly carriedOn: Record<string, string>;

  readonly clientCapabilities: Record<string, unknown>;

  /**
   * Whether the client itself declared this revision. `false` when the SERVER served an
   * unversioned call as 2026-07-28 (`transport.defaultProtocolVersion`, the Worker default): such a
   * client, typically a 2025-03-26 one, never agreed to the revision's input-request contract.
   */
  readonly clientDeclaredRevision: boolean;

  /**
   * Whether this request is a retry of one answered `input_required`: it carries `inputResponses`, or a verified
   * `requestState`.
   */
  readonly retried: boolean;

  /** The `requestState` this request carried, as sent; undefined when it carried none. */
  readonly receivedRequestState?: string;

  /** Why the `requestState` this request carried failed verification; undefined when it verified or none came. */
  readonly stateRejection?: Exclude<RequestStateDecodeFailure, 'absent'>;

  /** When a `requestState` minted from now on expires (epoch ms); undefined for the default lifetime. */
  stateExpiresAt?: number;

  /** What {@link settle} calls (see {@link beforeAsking}). */
  private readonly unsettled: Array<(late: Promise<void>) => Promise<void>> = [];

  /** Whether an answer that asks the client for something went out. */
  private asked = false;

  private readonly binding: RequestStateBinding;

  constructor(params: {
    /** `inputResponses` from the request params. */
    inputResponses?: InputResponses;
    /** Answers carried over from earlier rounds via a verified `requestState`. */
    carriedResponses?: InputResponses;
    /** Values the server carried over from the previous round via a verified `requestState`. */
    carriedValues?: Record<string, string>;
    /** Capabilities the client declared for this request. */
    clientCapabilities: Record<string, unknown>;
    /** Principal + request digest that new state will be bound to. */
    binding: RequestStateBinding;
    /** Whether the client declared this revision itself (default `true`). */
    clientDeclaredRevision?: boolean;
    /** The `requestState` the request carried, and why it failed verification when it did. */
    receivedRequestState?: { value: string; rejection?: Exclude<RequestStateDecodeFailure, 'absent'> };
  }) {
    // Fresh `inputResponses` win over carried ones for the same key: the client
    // is answering the question we just asked.
    this.responses = { ...(params.carriedResponses ?? {}), ...(params.inputResponses ?? {}) };
    this.retried =
      Object.keys(params.inputResponses ?? {}).length > 0 ||
      Object.keys(params.carriedResponses ?? {}).length > 0 ||
      Object.keys(params.carriedValues ?? {}).length > 0;
    this.carriedValues = Object.assign(Object.create(null), params.carriedValues);
    this.carriedOn = Object.assign(Object.create(null), params.carriedValues);
    this.clientCapabilities = params.clientCapabilities;
    this.clientDeclaredRevision = params.clientDeclaredRevision ?? true;
    this.binding = params.binding;
    this.receivedRequestState = params.receivedRequestState?.value;
    this.stateRejection = params.receivedRequestState?.rejection;
    if (this.receivedRequestState !== undefined && this.stateRejection !== undefined) {
      // The answers sent with it were given to the questions it names, and to no others
      for (const [name, value] of Object.entries(claimedValuesIn(this.receivedRequestState))) {
        if (name.startsWith(QUESTION_PREFIX) || name === CHANGED_ROUNDS)
          this.carriedValues[name] = this.carriedOn[name] = value;
      }
    }
  }

  /** The caller the `requestState` of this request is bound to. */
  get principal(): string {
    return this.binding.principal;
  }

  /** Every `requestState` minted from now on expires at `epochMs` (what it carries lives no longer). */
  expireStateAt(epochMs: number): void {
    this.stateExpiresAt = epochMs;
  }

  /** True when the client declared the capability a given request kind needs. */
  supports(kind: MrtrRequestKind): boolean {
    const declared = this.clientCapabilities[CAPABILITY_FOR_KIND[kind].capability];
    return typeof declared === 'object' && declared !== null;
  }

  /** True when the client declared support for elicitation in this request. */
  supportsElicitation(mode: 'form' | 'url' = 'form'): boolean {
    const declared = this.clientCapabilities['elicitation'];
    if (typeof declared !== 'object' || declared === null) return false;

    // `elicitation: {}` means form support implicitly (the schema's
    // "form mode only (implicit)" case). URL mode is never implicit — it sends
    // the user out of band, so the client has to opt in explicitly.
    const modes = declared as { form?: unknown; url?: unknown };
    if (mode === 'url') return modes.url !== undefined;
    return modes.form !== undefined || modes.url === undefined;
  }

  /**
   * Look up a recorded answer for the next call of `kind`, or record the
   * request and unwind.
   *
   * The spec forbids asking for something the client never said it supports, so
   * an undeclared capability fails fast with `-32021` rather than emitting an
   * `inputRequests` entry the client cannot honor.
   */
  private resolve<T>(
    kind: MrtrRequestKind,
    method: string,
    params: Record<string, unknown>,
    map: (raw: Record<string, unknown>) => T,
    /** Overrides the default capability gate (elicitation narrows it by mode). */
    gate?: { supported: boolean; required: Record<string, unknown> },
    /** Names the request instead of its place among the call's requests of this kind. */
    inputKey?: string,
    /** The question's digest, and what hears that it is another one, and in how many rounds of the call one was. */
    question?: { digest: string; onChange?: (changes: number) => void },
  ): T {
    const place = inputKey ?? this.nextKeyOf(kind);
    const [asked, changesBefore] = (question && this.carried(QUESTION_PREFIX + place)?.split(' ')) || [];
    const isAnother = asked !== undefined && asked !== question?.digest;
    const changes = (Number(changesBefore) || 0) + (isAnother ? 1 : 0);
    const key = changes > 0 ? `${place}.${changes}` : place;

    const recorded = this.responses[key];
    if (recorded && !isAnother) return map(recorded);

    const supported = gate ? gate.supported : this.supports(kind);
    if (!supported) {
      throw new MissingClientCapabilityError(
        gate ? gate.required : CAPABILITY_FOR_KIND[kind].required,
        `This request requires the \`${CAPABILITY_FOR_KIND[kind].capability}\` client capability`,
      );
    }

    if (isAnother) {
      const changedRounds = (Number(this.carried(CHANGED_ROUNDS)) || 0) + 1;
      question?.onChange?.(changedRounds);
      this.carry(CHANGED_ROUNDS, String(changedRounds));
    }
    if (question) this.carry(QUESTION_PREFIX + place, `${question.digest} ${changes}`);
    this.pending[key] = { method, params };
    throw new InputRequiredSignal(this.pending, this);
  }

  /** Whether the client answered the question named `inputKey`, in this round or an earlier one. */
  hasAnswer(inputKey: string): boolean {
    return Object.hasOwn(this.responses, inputKey);
  }

  /** Takes back what was asked for under the input scope `scope`, by a call that answers without it: it is not sent. */
  withdraw(scope: string): void {
    for (const key of Object.keys(this.pending)) if (key.startsWith(`${scope}/`)) delete this.pending[key];
  }

  /**
   * The value a previous round of this request carried under `name` (see {@link carry}), from its verified
   * `requestState`; undefined in a first round, or when the client sent no state, or state that failed verification.
   */
  carried(name: string): string | undefined {
    return Object.hasOwn(this.carriedValues, name) ? this.carriedValues[name] : undefined;
  }

  /**
   * Carries `value` under `name` to the retry, in the `requestState` minted from now on: integrity-protected and
   * bound to the caller and this request, like the answers; undefined stops carrying it. A value carried in from the
   * previous round is carried on unless replaced.
   */
  carry(name: string, value: string | undefined): void {
    if (value === undefined) delete this.carriedOn[name];
    else this.carriedOn[name] = value;
  }

  /**
   * Calls `settle` before an answer that asks the client for input or uploads is built, and waits for it, so what it
   * carries (see {@link carry}) is in that answer: for a call that runs beside the one that asked. `late` resolves when
   * the answer waits no longer. False when such an answer already went out: what is carried from now on reaches nobody.
   */
  beforeAsking(settle: (late: Promise<void>) => Promise<void>): boolean {
    if (this.asked) return false;
    this.unsettled.push(settle);
    return true;
  }

  /** Waits for what {@link beforeAsking} was given, at most {@link SETTLE_LIMIT_MS}: the answer is built right after. */
  async settle(): Promise<void> {
    if (this.unsettled.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, SETTLE_LIMIT_MS)));
      // A call that begins meanwhile is waited for as well
      while (this.unsettled.length > 0) {
        await Promise.allSettled(this.unsettled.splice(0).map((settle) => settle(late)));
      }
      clearTimeout(timer);
    }
    this.asked = true;
  }

  /** A `requestState` for the client to echo: the answers so far and the carried values, as they are now. */
  requestState(): string {
    const ttlMs = this.stateExpiresAt === undefined ? undefined : Math.max(0, this.stateExpiresAt - Date.now());
    return encodeRequestState(this.responses, this.binding, ttlMs, this.carriedOn);
  }

  /**
   * Resolve the next `elicit()` call. An `inputKey` names a question that is asked only on some runs (the call-tool
   * credential gate's connect page), so the call's other questions keep their keys across the replay. Any other
   * question gets an answer given to its place only while its message and schema are the ones the client was sent;
   * `onChange` hears in how many rounds of the call a question changed before it is asked again, and may throw instead.
   */
  resolveElicitation(
    pending: PendingElicitation,
    inputKey?: string,
    onChange?: (changes: number) => void,
  ): { status: ElicitStatus; content?: unknown } {
    // Gate on the MODE actually being asked for. A client that declared only
    // `form` cannot service a `url` elicitation, and the spec forbids emitting
    // an input request the client never said it supports.
    const mode = pending.mode ?? 'form';
    return this.resolve(
      'elicitation',
      'elicitation/create',
      {
        message: pending.message,
        requestedSchema: pending.requestedSchema,
        ...(pending.mode ? { mode: pending.mode } : {}),
        ...(pending.url ? { url: pending.url } : {}),
        ...(pending.elicitationId ? { elicitationId: pending.elicitationId } : {}),
      },
      toElicitResult,
      { supported: this.supportsElicitation(mode), required: { elicitation: { [mode]: {} } } },
      inputKey,
      inputKey === undefined
        ? { digest: questionDigest(pending.message, pending.requestedSchema), onChange }
        : undefined,
    );
  }

  /** The requests of each kind the calling code's input scope and the scopes inside it counted so far, by scope. */
  inputCounts(): InputCounts {
    const scope = getInputScope();
    const counts: InputCounts = {};
    for (const [name, counters] of this.counters) {
      if (scope === undefined || name === scope || name.startsWith(`${scope}/`)) counts[name] = { ...counters };
    }
    return counts;
  }

  /** Count on from `counts` (see {@link inputCounts}), as a call resumed past requests it does not ask again does. */
  restoreInputCounts(counts: unknown): void {
    if (typeof counts !== 'object' || counts === null) return;
    for (const [name, counted] of Object.entries(counts)) {
      const counters = { elicitation: 0, sampling: 0, roots: 0 };
      for (const kind of Object.keys(counters) as MrtrRequestKind[]) {
        const value: unknown = (counted as Record<string, unknown> | null)?.[kind];
        if (Number.isSafeInteger(value) && (value as number) >= 0) counters[kind] = value as number;
      }
      this.counters.set(name, counters);
    }
  }

  /** The next key of `kind` in the input scope of the calling code (`<scope>/<kind>-<n>`), counted per scope. */
  private nextKeyOf(kind: MrtrRequestKind): string {
    const scope = getInputScope();
    const counters = this.counters.get(scope ?? '') ?? { elicitation: 0, sampling: 0, roots: 0 };
    this.counters.set(scope ?? '', counters);
    counters[kind] += 1;
    const key = `${kind}-${counters[kind]}`;
    return scope === undefined ? key : `${scope}/${key}`;
  }

  /** Resolve the next `sample()` call. */
  resolveSampling(pending: PendingSampling): SamplingAnswer {
    const params: Record<string, unknown> = {
      messages: pending.messages,
      maxTokens: pending.maxTokens,
    };
    for (const key of ['systemPrompt', 'modelPreferences', 'temperature', 'stopSequences', 'metadata'] as const) {
      if (pending[key] !== undefined) params[key] = pending[key];
    }
    // `thisServer` / `allServers` are deprecated in this revision; only forward
    // `includeContext` when the client declared it supports context inclusion.
    const samplingCaps = this.clientCapabilities['sampling'] as { context?: unknown } | undefined;
    if (pending.includeContext !== undefined && (pending.includeContext === 'none' || samplingCaps?.context)) {
      params['includeContext'] = pending.includeContext;
    }

    return this.resolve('sampling', 'sampling/createMessage', params, (raw) => raw as unknown as SamplingAnswer);
  }

  /** Resolve the next `listRoots()` call. */
  resolveRoots(): RootsAnswer {
    return this.resolve('roots', 'roots/list', {}, (raw) => ({
      roots: Array.isArray(raw['roots']) ? (raw['roots'] as RootsAnswer['roots']) : [],
    }));
  }
}

/**
 * Build the `InputRequiredResult` body for a raised signal.
 *
 * `resultType` is set here rather than by the generic result decorator because
 * an interim result is precisely the case the decorator must not overwrite.
 */
export function buildInputRequiredResult(
  signal: Pick<InputRequiredSignal, 'inputRequests' | 'requestState'>,
): Record<string, unknown> {
  return {
    resultType: 'input_required',
    // As they are now, like the state: a call still at work may ask for more
    inputRequests: { ...signal.inputRequests },
    requestState: signal.requestState,
  };
}

/**
 * Build the `upload_required` result of the files extension. `content: []` keeps clients that parse every
 * `tools/call` result as a `CallToolResult` from refusing it.
 */
export function buildUploadRequiredResult(
  signal: Pick<UploadRequiredSignal, 'uploads' | 'requestState'>,
): Record<string, unknown> {
  return {
    resultType: UPLOAD_REQUIRED_RESULT_TYPE,
    content: [],
    uploads: signal.uploads,
    requestState: signal.requestState,
  };
}
