/**
 * Bridge state machine (issue #399).
 *
 *   Idle → Booting → Ready ⇄ Reloading
 *                           ↓ deadline
 *                        Degraded
 *
 * Owns the request buffer that absorbs inbound JSON-RPC frames while the
 * upstream child is mid-restart. When buffered requests exceed the
 * configured cap (default 8), the FSM synthesises an immediate
 * `dev_buffer_full` response so clients never silently lose frames.
 *
 * The FSM is transport-agnostic — `child-supervisor` and `upstream-client`
 * call into it; this module never touches sockets, child processes, or
 * file descriptors.
 */

import { DEV_BUFFER_FULL, DEV_RELOAD_DEADLINE, DEV_SERVER_UNREACHABLE, makeDevError } from './errors';
import type { JsonRpcFrame } from './stdio-framer';
import type { BridgeLogger } from './types';

export type BridgeState = 'Idle' | 'Booting' | 'Ready' | 'Reloading' | 'Degraded' | 'Stopping';

export interface InflightRequest {
  /** Original frame (kept for replay if the child dies before responding). */
  frame: JsonRpcFrame;
  /** Wall-clock when the bridge forwarded the frame to upstream. */
  forwardedAt: number;
}

export interface BridgeStateMachineOptions {
  log: BridgeLogger;
  bufferSize: number;
  reloadDeadlineMs: number;
  /** Send a JSON-RPC frame back to the client (stdio out). */
  respond(frame: JsonRpcFrame): void | Promise<void>;
  /** Forward a request frame to the upstream child. Implemented by the supervisor. */
  forward(frame: JsonRpcFrame): void | Promise<void>;
}

export interface BridgeStateMachine {
  readonly state: BridgeState;
  /** Bridge has begun launching the child — buffer inbound frames. */
  onBootStart(): void;
  /** Child reports ready — drain the buffer through `forward`. */
  onChildReady(): void;
  /** Child exited unexpectedly. If we were Ready, transition to Reloading. */
  onChildExit(reason: string): void;
  /** The upstream went away while its requests in flight still settle on their own: buffer new frames until ready. */
  onUpstreamLost(reason: string): void;
  /** Put back a request the upstream never took: sent at once when Ready, otherwise first in the buffer. */
  requeue(frame: JsonRpcFrame): Promise<void>;
  /** Watcher fired. Buffer inbound, start reload timer. */
  onWatcherEvent(trigger: string): void;
  /** Reload deadline elapsed without a ready signal. */
  /** `detail` (e.g. why the first boot failed) is added to every buffered request's error data. */
  onReloadDeadline(detail?: Record<string, unknown>): void;
  /** Inbound JSON-RPC frame from stdin. Routes to `forward` or buffers. */
  enqueue(frame: JsonRpcFrame): Promise<void>;
  /** Outbound JSON-RPC frame from upstream — relay to client. */
  relayUpstream(frame: JsonRpcFrame): Promise<void>;
  /** SIGTERM/SIGINT — flush buffer with `dev_server_unreachable` and stop. */
  stop(): Promise<void>;
  /** Number of frames currently buffered (testing hook). */
  bufferDepth(): number;
}

/** Whether a frame of the client answers a question of the server. */
function isAnswer(frame: JsonRpcFrame): boolean {
  const hasId = frame.id !== undefined && frame.id !== null;
  return hasId && frame.method === undefined && (frame.result !== undefined || frame.error !== undefined);
}

export function createBridgeStateMachine(options: BridgeStateMachineOptions): BridgeStateMachine {
  const { log, bufferSize, reloadDeadlineMs, respond, forward } = options;
  let state: BridgeState = 'Idle';
  const buffer: JsonRpcFrame[] = [];
  // Frames `requeue` put back in front of the buffer: they were sent before the frames a drain had not sent yet
  const requeued = new WeakSet<JsonRpcFrame>();
  const inflight = new Map<string | number, InflightRequest>();
  /** The ids of the questions the current child asked the client, whose answers go to that child only. */
  const openQuestions = new Set<string | number>();
  let reloadTimer: NodeJS.Timeout | undefined;
  let degradedDetail: Record<string, unknown> | undefined;
  // Monotonic token bumped every time the FSM leaves Ready. The async
  // drain loop started in onChildReady() captures the token at start
  // and bails out as soon as it changes — without this guard a watcher
  // event mid-drain would let buffered frames forward into the old
  // child (now being killed), producing stranded inflight entries and
  // potentially duplicate responses.
  let readyGen = 0;
  /** Bumped when a child is gone, so a drain that began for it knows that its answers go to no one. */
  let childGen = 0;

  function transition(next: BridgeState, info?: Record<string, unknown>): void {
    if (state === next) return;
    log.info('state-transition', { from: state, to: next, ...info });
    state = next;
  }

  function clearReloadTimer(): void {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = undefined;
    }
  }

  async function flushBufferAsResponses(code: number, reason: string, data?: Record<string, unknown>): Promise<void> {
    while (buffer.length > 0) {
      const f = buffer.shift();
      if (!f) break;
      const id = f.id ?? null;
      // Notifications (no id) and answers can't get a response — drop with a log line.
      if (id === null || isAnswer(f)) {
        log.warn('drop-notification', { method: f.method, reason });
        continue;
      }
      await respond(makeDevError(id, code, { reason, ...data }));
    }
  }

  async function failInflightAsResponses(reason: string, data?: Record<string, unknown>): Promise<void> {
    for (const [id, req] of inflight) {
      const idVal = typeof id === 'number' ? id : (id as string);
      await respond(makeDevError(idVal, DEV_SERVER_UNREACHABLE, { reason, ...data, method: req.frame.method }));
    }
    inflight.clear();
  }

  /** Forget the questions of a child that is gone, and the answers that wait for the next one. */
  function forgetQuestions(): void {
    childGen++;
    openQuestions.clear();
    const kept = buffer.filter((frame) => !isAnswer(frame));
    buffer.splice(0, buffer.length, ...kept);
  }

  const machine: BridgeStateMachine = {
    get state() {
      return state;
    },
    bufferDepth: () => buffer.length,

    onBootStart() {
      transition('Booting');
    },

    onChildReady() {
      clearReloadTimer();
      degradedDetail = undefined;
      transition('Ready', { bufferDepth: buffer.length });
      // Drain buffered requests in FIFO; preserve order on the wire.
      const drain = [...buffer];
      buffer.length = 0;
      const drainGen = readyGen;
      const drainChild = childGen;
      void (async () => {
        for (const [index, f] of drain.entries()) {
          // Bail out if the FSM left Ready (watcher event, child exit,
          // or stop()) — otherwise this drain would forward into a
          // child that's already being killed and duplicate responses
          // already sent by `failInflightAsResponses`. The frames it had
          // not sent yet go back to the buffer, or are answered when stopping;
          // answers to a child that is gone are left out.
          if (readyGen !== drainGen) {
            await keepUnsent(drain.slice(index).filter((frame) => childGen === drainChild || !isAnswer(frame)));
            return;
          }
          const hasRequestId = (typeof f.id === 'string' || typeof f.id === 'number') && !isAnswer(f);
          const requestId = hasRequestId ? (f.id as string | number) : null;
          // Re-mark as inflight when forwarding; relayUpstream will clear it.
          if (requestId !== null) {
            inflight.set(requestId, { frame: f, forwardedAt: Date.now() });
          }
          try {
            await forward(f);
          } catch (err) {
            log.error('forward-failed', { error: (err as Error).message });
            // Mirror the live-enqueue failure path: a request that never
            // reached the child must still resolve on the wire, otherwise
            // the MCP client sits on `Calling…` forever. Notifications
            // (`requestId === null`) have no caller waiting on a response.
            // Only respond while it is still in flight — otherwise
            // failInflightAsResponses() already sent the error.
            if (requestId !== null && inflight.delete(requestId)) {
              await respond(makeDevError(requestId, DEV_SERVER_UNREACHABLE, { reason: 'forward_failed' }));
            }
          }
        }
      })();
    },

    onChildExit(reason) {
      log.warn('child-exit', { reason, state });
      if (state === 'Stopping') return; // expected
      forgetQuestions();
      // Treat as a reload trigger if we were Ready; otherwise stay where we are.
      if (state === 'Ready' || state === 'Booting') {
        // Invalidate any in-progress drain that captured the prior readyGen.
        readyGen++;
        transition('Reloading', { trigger: 'child-exit', reason });
        // Inflight requests will never get a real response — synthesise one.
        void failInflightAsResponses('child_exit', { reason });
        scheduleReloadDeadline();
      } else if (state === 'Reloading') {
        // Two exits in a row — keep waiting for boot
      }
    },

    onUpstreamLost(reason) {
      if (state !== 'Ready' && state !== 'Booting') return;
      readyGen++;
      transition('Reloading', { trigger: 'upstream-lost', reason });
      scheduleReloadDeadline();
    },

    async requeue(frame) {
      if (frame.id !== undefined && frame.id !== null) inflight.delete(frame.id);
      if (state === 'Ready') {
        await machine.enqueue(frame);
        return;
      }
      requeued.add(frame);
      buffer.unshift(frame);
      if (state === 'Degraded' || state === 'Stopping') await keepUnsent([]);
    },

    onWatcherEvent(trigger) {
      if (state === 'Stopping' || state === 'Degraded') return;
      log.reloadEvent('start', { trigger });
      // Invalidate any in-progress drain so it stops forwarding into
      // the child that's about to be killed.
      readyGen++;
      forgetQuestions();
      transition('Reloading', { trigger });
      // Inflight requests will likely be killed when supervisor kills the
      // child. Respond now so the client spinner clears immediately.
      void failInflightAsResponses('reload', { trigger });
      scheduleReloadDeadline();
    },

    onReloadDeadline(detail) {
      log.error('reload-deadline-elapsed', { bufferDepth: buffer.length });
      transition('Degraded', { reason: 'reload_deadline' });
      degradedDetail = detail;
      // Deadline path → DEV_RELOAD_DEADLINE (not DEV_SERVER_UNREACHABLE).
      // The two map to distinct public error codes so clients can
      // distinguish "watcher reload took too long" from "child crashed".
      void flushBufferAsResponses(DEV_RELOAD_DEADLINE, 'deadline', { deadlineMs: reloadDeadlineMs, ...detail });
    },

    async enqueue(frame: JsonRpcFrame) {
      const answers = isAnswer(frame);
      if (answers && !openQuestions.delete(frame.id as string | number)) {
        log.warn('drop-answer', { reason: 'no_open_question' });
        return;
      }
      const isRequest = !answers && frame.id !== undefined && frame.id !== null;

      if (state === 'Ready') {
        if (isRequest) {
          inflight.set(frame.id as string | number, { frame, forwardedAt: Date.now() });
        }
        try {
          await forward(frame);
        } catch (err) {
          log.error('forward-failed', { error: (err as Error).message });
          if (isRequest && inflight.delete(frame.id as string | number)) {
            await respond(makeDevError(frame.id ?? null, DEV_SERVER_UNREACHABLE, { reason: 'forward_failed' }));
          }
        }
        return;
      }

      if (state === 'Degraded' || state === 'Stopping') {
        // Both states are terminal for new traffic — Degraded is post-
        // deadline (user code is broken), Stopping means SIGINT/SIGTERM
        // already fired. Buffering here is wrong because nothing will
        // drain it. Reject so the client spinner clears immediately.
        if (isRequest) {
          await respond(
            makeDevError(frame.id ?? null, DEV_SERVER_UNREACHABLE, {
              reason: state === 'Stopping' ? 'stopping' : 'degraded',
              ...(state === 'Degraded' ? degradedDetail : undefined),
            }),
          );
        } else {
          log.warn('drop-notification', {
            method: frame.method,
            reason: state === 'Stopping' ? 'stopping' : 'degraded',
          });
        }
        return;
      }

      // Idle / Booting / Reloading → buffer (will drain on onChildReady)
      if (buffer.length >= bufferSize) {
        if (isRequest) {
          await respond(makeDevError(frame.id ?? null, DEV_BUFFER_FULL, { capacity: bufferSize }));
        } else {
          log.warn('drop-notification', { method: frame.method, reason: 'buffer_full' });
        }
        return;
      }
      buffer.push(frame);
    },

    async relayUpstream(frame: JsonRpcFrame) {
      // Clear inflight if this is a response to a known id
      if (frame.id !== undefined && frame.id !== null && (frame.result !== undefined || frame.error !== undefined)) {
        inflight.delete(frame.id);
      } else if (frame.method !== undefined && frame.id !== undefined && frame.id !== null) {
        openQuestions.add(frame.id);
      }
      await respond(frame);
    },

    async stop() {
      // Invalidate any in-progress drain — same reason as the watcher /
      // child-exit paths: avoid forwarding into a child we're tearing
      // down.
      readyGen++;
      transition('Stopping');
      clearReloadTimer();
      // Inflight + buffered: respond once so the client's pending RPCs don't
      // dangle past the bridge exit.
      await failInflightAsResponses('stopping');
      await flushBufferAsResponses(DEV_SERVER_UNREACHABLE, 'stopping');
    },
  };
  return machine;

  /** Frames taken from the buffer but not sent: sent when ready again, buffered, or answered once nothing will send them. */
  async function keepUnsent(frames: JsonRpcFrame[]): Promise<void> {
    if (state === 'Ready') {
      const child = childGen;
      for (const frame of frames) {
        if (isAnswer(frame)) {
          if (childGen !== child) continue;
          openQuestions.add(frame.id as string | number);
        }
        await machine.enqueue(frame);
      }
      return;
    }
    let at = 0;
    while (at < buffer.length && requeued.has(buffer[at])) at++;
    buffer.splice(at, 0, ...frames);
    if (state === 'Stopping') await flushBufferAsResponses(DEV_SERVER_UNREACHABLE, 'stopping');
    if (state === 'Degraded') await flushBufferAsResponses(DEV_RELOAD_DEADLINE, 'deadline', degradedDetail);
  }

  function scheduleReloadDeadline(): void {
    clearReloadTimer();
    reloadTimer = setTimeout(() => {
      if (state === 'Reloading' || state === 'Booting') {
        // Mark deadline reached — supervisor stays alive, watcher retries.
        log.error('reload-deadline-fired');
        transition('Degraded', { reason: 'reload_deadline' });
        // Drain buffer with deadline-shaped error.
        void (async () => {
          while (buffer.length > 0) {
            const f = buffer.shift();
            if (!f) break;
            const id = f.id ?? null;
            if (id === null || isAnswer(f)) {
              log.warn('drop-notification', { method: f.method, reason: 'deadline' });
              continue;
            }
            await respond(makeDevError(id, DEV_RELOAD_DEADLINE, { deadlineMs: reloadDeadlineMs }));
          }
        })();
      }
    }, reloadDeadlineMs).unref();
  }
}
