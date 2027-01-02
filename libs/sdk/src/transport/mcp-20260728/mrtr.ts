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
 * A call made while a request is served (`this.callTool()`, an agent's tool
 * call, a call of a CodeCall script) keys its requests in a scope of its own
 * ({@link MrtrExchange.callScope}, `runInInputScope`), so calls never swap answers,
 * also when a later run gets one from a cache or makes them in another order. A
 * call whose arguments change on each run finds the answers to the same questions
 * ({@link MrtrExchange.nameOf} does the same for what is carried), and one it asks
 * instead of a question no run read the answer of counts as that question changed.
 *
 * `requestState` accumulates every answer gathered so far, so a multi-step tool
 * converges even if the client only echoes the most recent `inputResponses`.
 * It is signed and bound to the caller and the originating request — see
 * {@link ./request-state}.
 */
import { UPLOAD_REQUIRED_RESULT_TYPE, type InputRequests, type InputResponses } from '@frontmcp/protocol';
import { base64urlEncode, canonicalJson, hmacSha256, randomUUID } from '@frontmcp/utils';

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
  getRequestStateKey,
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

/**
 * The requests of each kind counted per input scope (`''` outside one), which keys them (`elicitation-2`), and the calls
 * counted per name (see {@link MrtrExchange.callScope}).
 */
export type InputCounts = Record<string, Record<MrtrRequestKind, number> | { calls: number }>;

/** A call made while a request is served, as {@link MrtrExchange.callScope} tells it from the request's other calls. */
export interface NestedCall {
  /** What the names of its scope begin with; the call's place follows. */
  prefix: string;
  /** The tool called. */
  name: string;
  args: unknown;
  /** The call's place among the calls of its prefix, from 1, when the caller knows it; counted otherwise. */
  place?: number;
  /** The first place of a call that runs: the calls before it are answered from a record. */
  since?: number;
  /** Set for a call whose arguments are not the server's own: with other arguments it is always another call. */
  exact?: boolean;
}

/** The name the calls that asked the client, or carry something, are carried under: the digest of each, by input scope. */
const CALLS_THAT_ASKED = 'frontmcp.calls';

/** The name what nested calls asked the client, or carry, is carried under (see {@link NestedTrace}). */
const NESTED_TRACES = 'frontmcp.nested';

/** The digest of no call, for a place whose call gave what it asked to another one. */
const NO_CALL = '';

/** What a nested call asked the client, or carries, by the key it is answered or carried under. */
interface NestedTrace {
  /** The digest of what it is, and of the calls it is made in, without the arguments that may change on each run. */
  what: string;
  /** The key it has in the scope of the call that has it now. */
  by: string;
  /** The digest of that call, */
  call: string;
  /** and its place among the calls of its tool, with those of the calls around it. */
  seat: string;
  /** Set once the call that asked came back with the same arguments and read the answer: it is that call's only. */
  kept?: true;
  /**
   * Of a question, while no run read its answer: where one in other words is asked instead of it, by its method and the
   * outermost call around it whose arguments may change.
   */
  open?: string;
}

/** An id made by `randomUUID()`: another one each time, so it says nothing of what is asked. */
const RANDOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** What a request asks the client, without the id of a URL question: a random one does not count in its address either. */
function askedIn({ elicitationId, ...asked }: Record<string, unknown>): Record<string, unknown> {
  const { url } = asked;
  if (typeof url !== 'string' || typeof elicitationId !== 'string' || !RANDOM_ID.test(elicitationId)) return asked;
  return { ...asked, url: url.split(elicitationId).join('') };
}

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

/**
 * Tells a call from others by its tool and arguments, and a question by its path and what it asks, under the key that
 * signs the `requestState` it is carried in.
 */
function callDigestOf(name: string, args: unknown): string {
  return base64urlEncode(hmacSha256(getRequestStateKey(), encoder.encode(`${name}\x00${jsonTextOf(args)}`)));
}

/** `args` as JSON; arguments JSON does not have are other ones each time. */
function jsonTextOf(args: unknown): string {
  try {
    return canonicalJson(args);
  } catch {
    return randomUUID();
  }
}

const encoder = new TextEncoder();

/** `name` in the input scope of the calling code. */
function inCallingScope(name: string): string {
  const scope = getInputScope();
  return scope === undefined ? name : `${scope}/${name}`;
}

/** The digests by input scope a carried value holds; none for a value of another shape. */
function digestsOf(carried: string | undefined): Map<string, string> {
  if (carried === undefined) return new Map();
  try {
    const entries = Object.entries(JSON.parse(carried) as Record<string, unknown>);
    return new Map(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return new Map();
  }
}

/** The traces a carried value holds, by key. */
function tracesOf(carried: string | undefined): Map<string, NestedTrace> {
  if (carried === undefined) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(carried) as Record<string, NestedTrace>));
  } catch {
    return new Map();
  }
}

/** The innermost of `scopes` that `key` is in. */
function scopeOf(key: string, scopes: Iterable<string>): string | undefined {
  let innermost: string | undefined;
  for (const scope of scopes) {
    if (key.startsWith(`${scope}/`) && scope.length > (innermost?.length ?? 0)) innermost = scope;
  }
  return innermost;
}

/** How long an answer that asks the client for something waits for the calls at work beside the one that asked. */
export const SETTLE_LIMIT_MS = 30_000;

/** What an {@link MrtrExchange} is made from: JSON values only. */
export interface MrtrExchangeParams {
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
}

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
  private readonly pending: InputRequests = Object.create(null);

  /** The key each pending question has in the scope of the code that asked, where another run's key names it. */
  private readonly pendingBy = new Map<string, string>();

  /** Per-scope, per-kind call counters, used to derive stable keys across a replay. */
  private readonly counters = new Map<string, Record<MrtrRequestKind, number>>();

  /** The nested calls of each prefix: how many were made, and the places they have. */
  private readonly calls = new Map<string, { made: number; skipped: number; taken: Set<number> }>();

  /** The input scopes that name the question asked in them (see {@link nameQuestion}). */
  private readonly questionScopes = new Set<string>();

  /** The call each call scope of this run was named for. */
  private readonly named = new Map<string, { digest: string; all: string; own: number; exact: boolean }>();

  /** The digest of the call that asked, or carries something, in each call scope, in this round or an earlier one. */
  private readonly asked: Map<string, string>;

  /** What nested calls asked, or carry, in this round and the earlier ones. */
  private readonly traces: Map<string, NestedTrace>;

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

  /**
   * Whether this request says that it repeats an earlier one, and nothing verified tells what that one came to: its
   * `requestState` failed verification, or it has answers and no state. What a resumed task has is from its record.
   */
  readonly unverifiedRetry: boolean;

  /** The `requestState` this request carried, as sent; undefined when it carried none. */
  readonly receivedRequestState?: string;

  /** Why the `requestState` this request carried failed verification; undefined when it verified or none came. */
  readonly stateRejection?: Exclude<RequestStateDecodeFailure, 'absent'>;

  /** When a `requestState` minted from now on expires (epoch ms); undefined for the default lifetime. */
  stateExpiresAt?: number;

  /** What {@link settle} calls (see {@link beforeAsking}). */
  private readonly unsettled: Array<(late: Promise<void>) => Promise<void>> = [];

  /** Whether an answer that asks the client for something went out. */
  private answered = false;

  /** What {@link end} calls (see {@link beforeEnd}). */
  private readonly ending: Array<() => Promise<unknown>> = [];

  private readonly binding: RequestStateBinding;

  /** @param params - Kept as {@link params}, from which another process makes the exchange a run of the request needs */
  constructor(readonly params: MrtrExchangeParams) {
    // Fresh `inputResponses` win over carried ones for the same key: the client
    // is answering the question we just asked.
    this.responses = Object.assign(Object.create(null), params.carriedResponses, params.inputResponses);
    const answered = Object.keys(params.inputResponses ?? {}).length > 0;
    const continues =
      Object.keys(params.carriedResponses ?? {}).length > 0 || Object.keys(params.carriedValues ?? {}).length > 0;
    this.retried = answered || continues;
    const { value: state, rejection } = params.receivedRequestState ?? {};
    this.unverifiedRetry = rejection !== undefined || (answered && !continues && !state);
    this.carriedValues = Object.assign(Object.create(null), params.carriedValues);
    this.carriedOn = Object.assign(Object.create(null), params.carriedValues);
    this.asked = digestsOf(this.carriedValues[CALLS_THAT_ASKED]);
    this.traces = tracesOf(this.carriedValues[NESTED_TRACES]);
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
    /** The digest of a question whose words are compared, and what hears in how many rounds of the call one changed. */
    question: { digest?: string; onChange?: (changes: number) => void } = {},
  ): T {
    const own = inputKey ?? this.nextKeyOf(kind);
    const isNamed = this.questionScopes.has(getInputScope() ?? '');
    const trace =
      inputKey === undefined ? this.traceOf(own, { method, asked: isNamed || askedIn(params) }, method) : undefined;
    const [place, isInstead] = trace ? this.keyOf(own, trace) : [own, false];
    const digest = isNamed ? undefined : question.digest;
    const [asked, changesBefore] = (digest !== undefined && this.carried(QUESTION_PREFIX + place)?.split(' ')) || [];
    const isAnother = asked !== undefined && asked !== digest;
    const changes = (Number(changesBefore) || 0) + (isAnother ? 1 : 0);
    const key = changes > 0 ? `${place}.${changes}` : place;

    const recorded = this.responses[key];
    if (recorded && !isAnother) {
      this.close(place);
      return map(recorded);
    }

    const supported = gate ? gate.supported : this.supports(kind);
    if (!supported) {
      throw new MissingClientCapabilityError(
        gate ? gate.required : CAPABILITY_FOR_KIND[kind].required,
        `This request requires the \`${CAPABILITY_FOR_KIND[kind].capability}\` client capability`,
      );
    }

    if (isAnother || isInstead) {
      const changedRounds = (Number(this.carried(CHANGED_ROUNDS)) || 0) + 1;
      question.onChange?.(changedRounds);
      this.carry(CHANGED_ROUNDS, String(changedRounds));
    }
    if (digest !== undefined) this.carry(QUESTION_PREFIX + place, `${digest} ${changes}`);
    this.pending[key] = { method, params };
    this.pendingBy.set(key, own);
    this.rememberCalls(own);
    throw new InputRequiredSignal(this.pending, this);
  }

  /** Whether the client answered the question named `inputKey`, in this round or an earlier one. */
  hasAnswer(inputKey: string): boolean {
    return Object.hasOwn(this.responses, inputKey);
  }

  /**
   * Says that the input scope `scope`, in the calling code's own, names the one question asked in it: in other words it
   * is still that question, and gets the answer given to it. For a question whose words count down, such as the time a
   * budget resets in.
   */
  nameQuestion(scope: string): void {
    this.questionScopes.add(inCallingScope(scope));
  }

  /**
   * What the calling code asks (by `method`) or carries, under `by` in its scope, as another run finds it again: by the
   * calls it is made in (`path`), without the arguments a tool of the server passes, which may change on each run.
   * Undefined outside such calls, where its key alone names it.
   */
  private traceOf(by: string, what: unknown, method?: string, path = by): NestedTrace | undefined {
    let call: string | undefined;
    let around: string | undefined;
    const seat: number[] = [];
    // The inner calls were named after the ones around them
    for (const [scope, { digest, all, own, exact }] of [...this.named].reverse()) {
      if (!path.startsWith(`${scope}/`)) continue;
      path = `${all}${exact ? digest : ''}${path.slice(scope.length)}`;
      around = exact ? around && `${all}${digest}${around.slice(scope.length)}` : all;
      call ??= digest;
      seat.unshift(own);
    }
    if (call === undefined || around === undefined) return undefined;
    const open = method && callDigestOf(around, method);
    return { what: callDigestOf(path, what), by, call, seat: seat.join('/'), ...(open && { open }) };
  }

  /**
   * The key of what `trace` tells: the one the same call gave it on an earlier run, or a call this run did not make, in
   * whose place the calling one runs with other arguments; else `key`, a new one. A call that came back with the same
   * arguments keeps the answers it read. Where several calls asked the same, the place tells them apart. With a new
   * question comes whether it is asked instead of another one.
   */
  private keyOf(key: string, trace: NestedTrace): [key: string, isInstead: boolean] {
    const traces = [...this.traces];
    const same = traces.filter(([, { what }]) => what === trace.what);
    const left = same.filter(([, { by, call, kept }]) => (!kept || call === trace.call) && !this.isMade(by));
    const [at, earlier] = traces.find(([, { by }]) => by === trace.by) ??
      left.find(([, { call }]) => call === trace.call) ??
      left.find(([, { seat }]) => seat === trace.seat) ??
      (same.length === 1 ? left[0] : undefined) ?? [key];
    const kept = earlier?.call === trace.call && this.responses[at] !== undefined;
    const leftScope = earlier && earlier.by !== trace.by && scopeOf(earlier.by, this.asked.keys());
    if (leftScope) this.asked.set(leftScope, NO_CALL);
    const isInstead = !earlier && this.replace(trace);
    this.rememberCalls(trace.by);
    this.traces.set(at, { ...trace, open: earlier ? earlier.open : trace.open, ...(kept && { kept }) });
    this.carryTraces();
    return [at, isInstead];
  }

  /**
   * Closes the question that `trace` is asked instead of: one its call asked on an earlier run, that this run did not ask
   * again, though no run read the answer. False when there is none.
   */
  private replace({ open, seat }: NestedTrace): boolean {
    if (open === undefined) return false;
    const left = [...this.traces].filter(([, earlier]) => earlier.open === open && !this.isMade(earlier.by));
    const replaced = left.find(([, earlier]) => earlier.seat === seat) ?? left[0];
    if (!replaced) return false;
    this.close(replaced[0]);
    return true;
  }

  /** The question asked under `key` was answered, or is not asked any more: no other one is asked instead of it. */
  private close(key: string): void {
    const trace = this.traces.get(key);
    if (trace?.open === undefined) return;
    this.traces.set(key, { ...trace, open: undefined });
    this.carryTraces();
  }

  private carryTraces(): void {
    this.carry(NESTED_TRACES, JSON.stringify(Object.fromEntries(this.traces)));
  }

  /** Whether this run made the call that has `by` in its scope, or was resumed after it. */
  private isMade(by: string): boolean {
    const scope = scopeOf(by, this.asked.keys());
    if (scope === undefined || this.named.has(scope)) return true;
    return [...this.calls].some(
      ([all, { skipped }]) => scope.startsWith(all) && Number.parseInt(scope.slice(all.length), 10) <= skipped,
    );
  }

  /**
   * The name to carry `what` under (see {@link carry}): the one an earlier run of the request carried it under, for the
   * same call, or for one in whose place the calling code runs now with other arguments; `name` otherwise.
   */
  nameOf(name: string, what: string): string {
    const trace = this.traceOf(inCallingScope(name), what, undefined, inCallingScope(''));
    return trace ? this.keyOf(name, trace)[0] : name;
  }

  /**
   * The input scope of a call made while this request is served, for `runInInputScope`: `<prefix><place>`. The same call
   * gets the scope it asked the client in on an earlier run, wherever this run makes it. A call no earlier run asked for
   * takes its own place, or the next one where no other call asked.
   */
  callScope({ prefix, name, args, place, since = 1, exact = false }: NestedCall): string {
    const all = inCallingScope(prefix);
    const calls = this.calls.get(all) ?? { made: 0, skipped: 0, taken: new Set<number>() };
    this.calls.set(all, calls);
    calls.made += 1;

    const digest = callDigestOf(name, args);
    const free = (at: number): boolean => at >= since && at > calls.skipped && !calls.taken.has(at);
    const askedAt = (at: number): string | undefined => this.asked.get(`${all}${at}`);
    const own = place ?? calls.made;
    let at = free(own) && askedAt(own) === digest ? own : this.placeAsked(all, digest, free);
    if (at === undefined) for (at = own; !free(at) || askedAt(at) !== undefined;) at += 1;
    calls.taken.add(at);
    this.named.set(`${all}${at}`, { digest, all, own, exact });
    return `${prefix}${at}`;
  }

  /**
   * The calls named `<prefix><place>` in the calling code's scope are made again in this request: each finds the scope it
   * had, and what is asked there, and in scopes inside it, is counted from the start, so it reads the answers it has.
   * What a scope that names its question asks (see {@link nameQuestion}) is counted on: an answer given there was for one
   * call, and the same question about another call is asked for itself.
   */
  restartCalls(prefix: string): void {
    const all = inCallingScope(prefix);
    for (const name of [...this.calls.keys()]) if (name.startsWith(all)) this.calls.delete(name);
    for (const scope of [...this.named.keys()]) if (scope.startsWith(all)) this.named.delete(scope);
    for (const scope of [...this.counters.keys()]) {
      if (scope.startsWith(all) && !this.questionScopes.has(scope)) this.counters.delete(scope);
    }
  }

  /** The first free place of the calls named `all` where an earlier run's call of the same digest asked. */
  private placeAsked(all: string, digest: string, free: (at: number) => boolean): number | undefined {
    const places = [...this.asked]
      .filter(([scope, asked]) => asked === digest && scope.startsWith(all))
      .map(([scope]) => Number(scope.slice(all.length)))
      .filter((at) => Number.isSafeInteger(at) && free(at));
    return places.length > 0 ? Math.min(...places) : undefined;
  }

  /** Carries the calls whose scopes hold `key` to the retry, which finds the place of each by its digest. */
  private rememberCalls(key: string): void {
    for (const [scope, { digest }] of this.named) if (key.startsWith(`${scope}/`)) this.asked.set(scope, digest);
    if (this.asked.size > 0) this.carry(CALLS_THAT_ASKED, JSON.stringify(Object.fromEntries(this.asked)));
  }

  /**
   * Takes back what was asked for under `scope`, an input scope in the calling code's own, by a call that answers without
   * it: it is not sent.
   */
  withdraw(scope: string): void {
    const all = inCallingScope(`${scope}/`);
    for (const key of Object.keys(this.pending)) {
      if ((this.pendingBy.get(key) ?? key).startsWith(all)) delete this.pending[key];
    }
    for (const [key, { by }] of this.traces) if (by.startsWith(all)) this.close(key);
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
    if (this.answered) return false;
    this.unsettled.push(settle);
    // What is carried of a call is found again under the call's scope, so the retry needs that scope to be the same
    const scope = getInputScope();
    if (scope !== undefined) this.rememberCalls(`${scope}/`);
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
    this.answered = true;
  }

  /** Calls `end` before the request's last answer goes out, one that asks the client for nothing, and waits for it. */
  beforeEnd(end: () => Promise<unknown>): void {
    this.ending.push(end);
  }

  /** Says that the request is over: nothing is to come of it, unless an answer that asks the client for something did. */
  async end(): Promise<void> {
    if (!this.answered) await Promise.allSettled(this.ending.splice(0).map((end) => end()));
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

  /** The requests and calls the calling code's input scope and the scopes inside it counted so far, by scope. */
  inputCounts(): InputCounts {
    const scope = getInputScope();
    const counts: InputCounts = Object.create(null);
    const within = (name: string) => scope === undefined || name === scope || name.startsWith(`${scope}/`);
    for (const [name, counters] of this.counters) if (within(name)) counts[name] = { ...counters };
    for (const [name, { made }] of this.calls) if (within(name)) counts[name] = { calls: made };
    return counts;
  }

  /** Count on from `counts` (see {@link inputCounts}), as a call resumed past requests it does not ask again does. */
  restoreInputCounts(counts: unknown): void {
    if (typeof counts !== 'object' || counts === null) return;
    for (const [name, counted] of Object.entries(counts)) {
      const calls: unknown = (counted as { calls?: unknown } | null)?.calls;
      if (calls !== undefined) {
        const made = Number.isSafeInteger(calls) && (calls as number) >= 0 ? (calls as number) : 0;
        this.calls.set(name, { made, skipped: made, taken: new Set() });
        continue;
      }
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

  /**
   * Resolve the next `sample()` call. A prompt gets the answer given to its place, and in a call whose arguments change
   * on each run the one given to the same prompt; `onChange` hears of another one there, as with
   * {@link resolveElicitation}.
   */
  resolveSampling(pending: PendingSampling, onChange?: (changes: number) => void): SamplingAnswer {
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

    const answerOf = (raw: Record<string, unknown>) => raw as unknown as SamplingAnswer;
    return this.resolve('sampling', 'sampling/createMessage', params, answerOf, undefined, undefined, { onChange });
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
