/**
 * Newline-delimited JSON-RPC framer for the dev bridge (issue #399).
 *
 * Reads `process.stdin` and yields complete JSON-RPC frames. Writes
 * complete frames to `process.stdout` (atomic per `\n` boundary). Parser
 * state is preserved across chunks so frames split arbitrarily on the
 * wire still parse.
 *
 * MCP stdio framing per spec is newline-delimited JSON (`\n`-terminated
 * UTF-8). We do NOT implement LSP-style `Content-Length` framing — it's
 * not in the MCP spec and adding it would silently shadow real JSON
 * bodies that happen to start with `C`.
 */

import type { Readable, Writable } from 'node:stream';

import { makeDevError } from './errors';
import type { BridgeLogger } from './types';

export interface JsonRpcFrame {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface StdioFramerOptions {
  input: Readable;
  output: Writable;
  log: BridgeLogger;
  onFrame: (frame: JsonRpcFrame) => void | Promise<void>;
  /** Called once when the input stream ends or closes (the MCP client went away). */
  onClose?: () => void;
  /** The longest line, in characters, the framer reads; a longer one is skipped with a parse error. */
  maxFrameChars?: number;
}

/** The line limit of the MCP SDK's stdio transport: 10 MiB. */
export const MAX_STDIO_FRAME_CHARS = 10 * 1024 * 1024;

export interface StdioFramer {
  start(): void;
  /** Write a single frame as a newline-terminated JSON line. Resolves on `'drain'` when backpressure kicks in, at once after `stop()`. */
  write(frame: JsonRpcFrame): Promise<void>;
  stop(): void;
}

/**
 * Build a newline-delimited JSON framer bound to the supplied streams.
 *
 * Parse errors (malformed JSON between newlines) emit a `-32700` Parse
 * error response back on the output stream and continue — a malformed
 * frame must not kill the bridge.
 */
export function createStdioFramer(options: StdioFramerOptions): StdioFramer {
  const { input, output, log, onFrame, onClose, maxFrameChars = MAX_STDIO_FRAME_CHARS } = options;
  let buffer = '';
  // True after a line passed `maxFrameChars`, until its newline arrives
  let skippingLongLine = false;
  // How much of `buffer` holds no newline, so a chunk is searched once rather than with every chunk after it
  let searchedUpTo = 0;
  // True while `output.write` is signalling backpressure. Read by `onData`
  // to pause the inbound stream so we don't keep buffering frames when the
  // outbound side can't keep up.
  let paused = false;
  let drainResolvers: Array<() => void> = [];
  // After stop() no 'drain' listener is attached, so a write must not wait for one.
  let stopped = false;

  function flushBuffer(): void {
    let nl: number;
    while ((nl = buffer.indexOf('\n', searchedUpTo)) >= 0) {
      const raw = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      searchedUpTo = 0;
      if (raw.length === 0) continue;
      if (raw.length > maxFrameChars) {
        refuseLongLine();
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        log.warn('parse-error', { raw: raw.slice(0, 200), error: (err as Error).message });
        // `makeDevError` returns a strict JSON-RPC error shape that
        // structurally satisfies `JsonRpcFrame`; the dev bridge owns both
        // sides of this constructor, so write() trusts the payload.
        void write(makeDevError(null, -32700, { reason: 'parse_error' }));
        continue;
      }
      if (!parsed || typeof parsed !== 'object') {
        // Per JSON-RPC 2.0, every frame must be an object. A bare `42` or
        // `"string"` line is just as invalid as garbage JSON — emit the
        // same -32700 envelope so the client doesn't get inconsistent
        // behaviour depending on whether the parser stage or the shape
        // check rejected the input.
        log.warn('parse-error', { raw: raw.slice(0, 200), reason: 'not_object' });
        void write(makeDevError(null, -32700, { reason: 'not_object' }));
        continue;
      }
      // Don't drop the onFrame promise. `onFrame` is user-supplied (the
      // state machine in the production wiring) and can reject — if we
      // void the rejection, Node bubbles it as an unhandledRejection and
      // crashes the bridge. Funnel it through the logger instead.
      void Promise.resolve(onFrame(parsed as JsonRpcFrame)).catch((err: unknown) => {
        log.error('on-frame-error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    searchedUpTo = buffer.length;
    // A trailing carriage return may be the first half of a CRLF, so it does not count against the limit yet
    if (buffer.length - (buffer.endsWith('\r') ? 1 : 0) > maxFrameChars) {
      buffer = '';
      searchedUpTo = 0;
      skippingLongLine = true;
      refuseLongLine();
    }
  }

  function refuseLongLine(): void {
    log.warn('parse-error', { reason: 'frame_too_large', maxFrameChars });
    void write(makeDevError(null, -32700, { reason: 'frame_too_large' }));
  }

  let closed = false;
  function onInputClosed(): void {
    if (closed) return;
    closed = true;
    onClose?.();
  }

  function onData(chunk: Buffer | string): void {
    let text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    if (skippingLongLine) {
      const newline = text.indexOf('\n');
      if (newline < 0) return;
      skippingLongLine = false;
      text = text.slice(newline + 1);
    }
    buffer += text;
    flushBuffer();
  }

  function write(frame: JsonRpcFrame): Promise<void> {
    return new Promise<void>((resolve) => {
      const line = JSON.stringify(frame) + '\n';
      const ok = output.write(line);
      if (ok || stopped) return resolve();
      // Backpressure: pause inbound parsing AND the input stream so we
      // stop accumulating frames in `buffer` until drain. `input.pause()`
      // is a no-op on streams that don't support flow-mode pausing.
      if (!paused) {
        paused = true;
        input.pause?.();
      }
      drainResolvers.push(resolve);
    });
  }

  function onDrain(): void {
    if (paused) {
      paused = false;
      input.resume?.();
    }
    const resolvers = drainResolvers;
    drainResolvers = [];
    for (const r of resolvers) r();
  }

  return {
    start: () => {
      input.setEncoding?.('utf-8');
      input.on('data', onData);
      input.on('end', onInputClosed);
      input.on('close', onInputClosed);
      output.on('drain', onDrain);
    },
    write,
    stop: () => {
      stopped = true;
      input.off('data', onData);
      input.off('end', onInputClosed);
      input.off('close', onInputClosed);
      output.off('drain', onDrain);
      // Settle any queued write() promises so callers blocked on
      // backpressure don't hang past shutdown. Resume the input stream
      // symmetrically (we may have paused it on backpressure) so the
      // caller doesn't inherit a paused stdin.
      if (paused) {
        paused = false;
        input.resume?.();
      }
      const resolvers = drainResolvers;
      drainResolvers = [];
      for (const r of resolvers) r();
    },
  };
}
