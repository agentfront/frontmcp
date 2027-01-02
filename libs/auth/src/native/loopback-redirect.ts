import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { trimTrailing } from '@frontmcp/utils';

import { isFromAnotherUser } from './loopback-peer';
import { NativeSignInError } from './native-sign-in.error';

const LOOPBACK_HOST = '127.0.0.1';
const NOT_THIS_SIGN_IN =
  '<!doctype html><title>Sign-in failed</title><p>This is not the sign-in the application is waiting for.</p>';

const ANOTHER_USER =
  '<!doctype html><title>Sign-in refused</title><p>This browser runs as another user of this machine than the one who ' +
  'is signing in, so nothing of the sign-in was sent to it. Open the page in a browser of that user, or start the ' +
  'sign-in again as the user of this browser.</p>';

const OPENED_ELSEWHERE =
  '<!doctype html><title>Sign-in ended</title><p>The page of this sign-in was opened elsewhere before, so the sign-in ' +
  'has ended. Return to the application and start it again.</p>';

export interface LoopbackRedirectOptions {
  /** A port, or an inclusive range to take the first free one from; `0` (the default) is any free port. */
  port?: number | readonly [number, number];
  path: string;
  timeoutMs: number;
  state: string;
  issuer: string;
  /** The server promised an RFC 9207 `iss` on every authorization response. */
  issRequired: boolean;
  /** Take the authorization response from the browser of any user of the machine. */
  callbackFromAnyUser?: boolean;
}

export interface LoopbackRedirect {
  redirectUri: string;
  /** The authorization code, once the browser comes back with one. */
  code: Promise<string>;
  /**
   * A URL of the listener that sends the browser on to `url`, to put on a command line in its place. It does so once: a
   * second request for it ends the sign-in, whose page somebody else may have then.
   */
  urlThatOpens(url: string): string;
  close(): void;
}

/**
 * A one-shot HTTP listener on 127.0.0.1 for the authorization response (RFC 8252 §7.3). Only a response that carries
 * the sign-in's `state` settles it, with its code or its error; any other request is answered 400 and the listener
 * keeps waiting, until the timeout. So does one that the system shows as another user's (Linux): it is answered 403 and a
 * page that says so, and the timeout names it. Where the system does not say whose a connection is, each is answered.
 */
export async function listenForRedirect(options: LoopbackRedirectOptions): Promise<LoopbackRedirect> {
  const candidates = candidatePorts(options.port ?? 0);
  const server = createServer();
  const port = await listenOnFreePort(server, candidates);
  const redirectUri = `http://${LOOPBACK_HOST}:${port}${options.path}`;
  const openPath = `${trimTrailing(options.path, '/')}/open`;
  let pageUrl: string | undefined;
  let isOpened = false;
  let refusedAnotherUser = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };

  const code = new Promise<string>((resolve, reject) => {
    timer = setTimeout(() => {
      close();
      const refused = refusedAnotherUser ? '; a browser that runs as another user of this machine was refused' : '';
      const waited = `No sign-in came back within ${Math.round(options.timeoutMs / 1000)}s`;
      reject(new NativeSignInError('timeout', waited + refused));
    }, options.timeoutMs);
    const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const isAnotherUser = await isFromAnotherUser(req.socket);
      let url: URL;
      try {
        url = new URL(req.url ?? '/', redirectUri);
      } catch {
        // A target that is no URL (`//`) is not the callback: refuse it, and keep waiting for the callback.
        res.writeHead(400).end();
        return;
      }
      if (isAnotherUser && !(options.callbackFromAnyUser && url.pathname === options.path)) {
        refusedAnotherUser = true;
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(ANOTHER_USER);
        return;
      }
      if (url.pathname === openPath && pageUrl !== undefined) {
        // Who hung up meanwhile gets nothing, and has not opened the page
        if (req.socket.destroyed) return;
        if (isOpened) {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
          res.end(OPENED_ELSEWHERE, close);
          reject(new NativeSignInError('opened_elsewhere', 'The sign-in page was opened elsewhere; sign in again'));
          return;
        }
        isOpened = true;
        res.writeHead(302, { location: pageUrl, 'cache-control': 'no-store', connection: 'close' }).end();
        return;
      }
      if (url.pathname !== options.path) {
        res.writeHead(404).end();
        return;
      }
      if (url.searchParams.get('state') !== options.state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(NOT_THIS_SIGN_IN);
        return;
      }
      const outcome = readAuthorizationResponse(url.searchParams, options);
      res.writeHead(outcome.ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(
        outcome.ok
          ? '<!doctype html><title>Signed in</title><p>Signed in. You can close this window.</p>'
          : '<!doctype html><title>Sign-in failed</title><p>Sign-in failed. Return to the application for details.</p>',
        close,
      );
      if (outcome.ok) resolve(outcome.code);
      else reject(outcome.error);
    };
    server.on('request', (req, res) => {
      answer(req, res).catch(() => res.destroy());
    });
  });
  code.catch(() => undefined);

  const urlThatOpens = (url: string) => {
    pageUrl = url;
    return `http://${LOOPBACK_HOST}:${port}${openPath}`;
  };
  return { redirectUri, code, urlThatOpens, close };
}

function readAuthorizationResponse(
  params: URLSearchParams,
  options: LoopbackRedirectOptions,
): { ok: true; code: string } | { ok: false; error: NativeSignInError } {
  const fail = (code: string, message: string) => ({ ok: false as const, error: new NativeSignInError(code, message) });
  const iss = params.get('iss');
  if (iss !== null ? iss !== options.issuer : options.issRequired) {
    return fail('issuer_mismatch', `The authorization response is not from ${options.issuer}`);
  }
  const error = params.get('error');
  if (error) {
    const description = params.get('error_description');
    return fail(error, description ? `${error}: ${description}` : `The authorization server answered ${error}`);
  }
  const code = params.get('code');
  if (!code) return fail('missing_code', 'The authorization response carries no code');
  return { ok: true, code };
}

/** The ports to try: one port, where `0` is any free one, or an inclusive range of ports from 1 to 65535. */
function candidatePorts(port: unknown): readonly [number, number] {
  const isPort = (value: unknown, lowest: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= lowest && value <= 65_535;
  if (isPort(port, 0)) return [port, port];
  // A JavaScript caller can pass anything: only a pair of ports is a range.
  if (Array.isArray(port) && port.length === 2) {
    const [first, last]: unknown[] = port;
    if (isPort(first, 1) && isPort(last, 1) && first <= last) return [first, last];
  }
  const given = Array.isArray(port) ? `[${port.join(', ')}]` : typeof port === 'number' ? String(port) : typeof port;
  throw new NativeSignInError(
    'invalid_port',
    `redirectPort must be a port from 0 to 65535 (0 is any free port), or a range [first, last] of ports from 1 ` +
      `to 65535 with first <= last; got ${given}`,
  );
}

async function listenOnFreePort(server: Server, [first, last]: readonly [number, number]): Promise<number> {
  let lastError: unknown;
  for (let candidate = first; candidate <= last; candidate++) {
    try {
      return await listen(server, candidate);
    } catch (error) {
      lastError = error;
    }
  }
  const range = first === last ? `port ${first}` : `ports ${first}-${last}`;
  throw new NativeSignInError(
    'port_unavailable',
    `Could not listen on ${LOOPBACK_HOST} ${range}: ${describe(lastError)}`,
  );
}

/** One bind attempt, which leaves none of its handlers on the server, however it ends. */
function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const settle = () => {
      server.off('error', onError);
      server.off('listening', onListening);
    };
    const onError = (error: Error) => {
      settle();
      reject(error);
    };
    const onListening = () => {
      settle();
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, LOOPBACK_HOST);
    } catch (error) {
      settle();
      reject(error);
    }
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
