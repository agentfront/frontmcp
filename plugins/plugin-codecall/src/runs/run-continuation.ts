import { getInputScope } from '@frontmcp/sdk';
import { canonicalJson, randomUUID, sha256Hex } from '@frontmcp/utils';

import type { CarriedRunContinuation } from './run-record.types';

/** The part of the request's MRTR exchange that carries a value to the client's retry in its `requestState`. */
export interface CarryingExchange {
  /** Whether the request repeats an earlier one, and no verified `requestState` tells what that one came to. */
  readonly unverifiedRetry?: boolean;
  carried?(name: string): string | undefined;
  carry?(name: string, value: string | undefined): void;
  requestState?(): string;
  /** Calls `settle` before an answer that asks the client for something is built; false when one already went out. */
  beforeAsking?(settle: (late: Promise<void>) => Promise<void>): boolean;
  /** The input scope of a call made while the request is served, which it has again on the retry. */
  callScope?(call: {
    prefix: string;
    name: string;
    args: unknown;
    place?: number;
    since?: number;
    exact?: boolean;
  }): string;
  /** Calls `end` before the request's last answer goes out, one that asks the client for nothing. */
  beforeEnd?(end: () => Promise<unknown>): void;
  /** Says that the calls of `prefix` are made again in this request, from the first or from a later one. */
  restartCalls?(prefix: string): void;
  /** The name `what` was carried under on an earlier run, also in a call whose arguments change; `name` otherwise. */
  nameOf?(name: string, what: string): string;
  /** Says that an input scope names the one question asked in it, which is the same one in other words. */
  nameQuestion?(scope: string): void;
  /** Takes back the questions asked under an input scope. */
  withdraw?(scope: string): void;
  /** When the `requestState` expires (epoch ms), where the request set it. */
  readonly stateExpiresAt?: number;
}

/**
 * The prefix of the names a run is carried under in the MRTR `requestState`: one name per call of a CodeCall tool in the
 * request (see {@link continuationNameOf}).
 */
const RUN_CONTINUATION = 'codecall.run';

/**
 * Carried with every continuation, with what the request's calls share ({@link RequestRuns}): the retry carries the
 * runs of its request, so a call without one paused none.
 */
export const CARRIES_RUNS = 'codecall.runs';

/** What the CodeCall calls of one request share, in all its rounds. */
export interface RequestRuns {
  /** The id of the request, under which it has one place among those of its caller (see `RunStarts.holdPlace`). */
  id: string;
  /** The names of the runs that an earlier round, or this one, left at work when it was answered. */
  running: string[];
}

const requestRuns = new WeakMap<object, RequestRuns>();

/** What the CodeCall calls of the request of `exchange` share. */
export function requestRunsOf(exchange: CarryingExchange): RequestRuns {
  let runs = requestRuns.get(exchange);
  if (!runs) {
    const carried: unknown = JSON.parse(exchange.carried?.(CARRIES_RUNS) ?? '{}');
    runs = { id: randomUUID(), running: [], ...(carried as Partial<RequestRuns>) };
    requestRuns.set(exchange, runs);
  }
  return runs;
}

/** How many calls of each CodeCall request, in each input scope, a request's MRTR exchange has seen so far. */
const callsSeen = new WeakMap<object, Map<string, number>>();

/** The input scope of everything a run asks the client for. */
export function runScopeOf(runId: string): string {
  return `codecall/${runId}`;
}

/** The MRTR exchange of a request (protocol 2026-07-28), which carries values to the client's retry. */
export function carryingExchangeOf(context: object | undefined): CarryingExchange | undefined {
  return (context as { getMrtrExchange?(): CarryingExchange | undefined } | undefined)?.getMrtrExchange?.();
}

/**
 * The name the run of one call of a CodeCall tool is carried under: its input scope, its request, and how many of the
 * same requests came before it in the request's exchange, so each of several calls in one request reads only its own.
 * In a tool whose arguments change on each run, it is the name an earlier run gave the call. Each call asks for its
 * name once.
 */
export function continuationNameOf(exchange: CarryingExchange, requestKey: string): string {
  const call = canonicalJson([getInputScope() ?? null, requestKey]);
  const seen = callsSeen.get(exchange) ?? new Map<string, number>();
  callsSeen.set(exchange, seen);
  const place = (seen.get(call) ?? 0) + 1;
  seen.set(call, place);
  const name = `${RUN_CONTINUATION}/${sha256Hex(`${call}#${place}`)}`;
  return exchange.nameOf?.(name, requestKey) ?? name;
}

/** Carries `continuation` under `name` to the client's retry. */
export function carryRun(exchange: CarryingExchange, name: string, continuation: CarriedRunContinuation): void {
  const runs = requestRunsOf(exchange);
  if (continuation.running && !runs.running.includes(name)) runs.running.push(name);
  exchange.carry?.(name, JSON.stringify(continuation));
  exchange.carry?.(CARRIES_RUNS, JSON.stringify(runs));
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A continuation as stored or carried (`{"runId","pauseId"}`, with `"argumentsHash"` when the pause has corrected
 * arguments, `{"runId","round","until"}`, with `"asked"` when a person is asked to approve a call, or
 * `{"runId","ended":true,"outcome"}`, with `"running":true` when it was still at work), or undefined for anything else.
 */
export function continuationOf(text: string | undefined): CarriedRunContinuation | undefined {
  if (!text) return undefined;
  try {
    const continuation = JSON.parse(text) as Record<string, unknown>;
    const { runId, pauseId, argumentsHash, ended, running, outcome, round, until, asked } = continuation;
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return undefined;
    if (pauseId !== undefined && (typeof pauseId !== 'string' || !RUN_ID.test(pauseId))) return undefined;
    if (ended !== undefined && (ended !== true || pauseId !== undefined)) return undefined;
    if (outcome !== undefined && (typeof outcome !== 'string' || !RUN_ID.test(outcome))) return undefined;
    if (round !== undefined && (typeof round !== 'string' || !RUN_ID.test(round) || !Number.isSafeInteger(until)))
      return undefined;
    return {
      runId,
      ...(pauseId !== undefined && { pauseId, ...(typeof argumentsHash === 'string' && { argumentsHash }) }),
      ...(ended === true && { ended, ...(running === true && { running }), ...(outcome !== undefined && { outcome }) }),
      ...(round !== undefined && { round, until: until as number, ...(typeof asked === 'string' && { asked }) }),
    };
  } catch {
    return undefined;
  }
}

/** The key of a request a link names: the tool and the SHA-256 of its arguments' canonical JSON. */
export function requestKeyOf(tool: string, args: unknown): string {
  return `${tool}:${sha256Hex(canonicalJson(args ?? null))}`;
}

/** The key of the `codecall.execute` request that ran `script` with `allowedTools`: the request a paused run is linked to. */
export function executeRequestKeyOf({ script, allowedTools }: { script: string; allowedTools?: string[] }): string {
  return requestKeyOf('codecall.execute', { script, allowedTools });
}
