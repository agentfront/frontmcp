// file: libs/sdk/src/channel/sources/webhook.source.ts

import { parseBearerToken, sha256, timingSafeEqual } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';
import type { ChannelWebhookRequest, ChannelWebhookSource } from '../../common/metadata/channel.metadata';
import { runOnSurface } from '../../context/call-surface';
import type { SignedRequestClaims, SignedRequestRefusal } from '../../signed-request/signed-request.claims';
import type { ChannelInstance } from '../channel.instance';

/**
 * Webhook request context passed to channel handlers.
 */
export type WebhookPayload = ChannelWebhookRequest;

/** Why a webhook request did not reach its channel: the `auth` check's reason, or `verify` said no. */
export type ChannelWebhookRefusal = SignedRequestRefusal | 'bad secret' | 'not verified';

const encoder = new TextEncoder();

/**
 * Creates an Express/Fastify-compatible middleware handler for a webhook channel.
 *
 * The middleware:
 * 1. Accepts POST requests at the configured path
 * 2. Checks the sender with the source's `auth` and `verify`, and answers 401 when either refuses (415 when an
 *    `hmac` signature needs the raw bytes of a body the host did not keep; `verify` then gets no `rawBody`), or 503
 *    when the store that remembers signed requests does not answer
 * 3. Passes the request body and its raw bytes to the channel's onEvent handler
 * 4. Pushes the resulting notification to all capable Claude Code sessions
 * 5. Returns 200 on success, 500 on error
 *
 * @param channel - The channel instance
 * @param sourceConfig - The webhook source configuration
 * @param logger - Logger instance
 * @param claims - The scope's claims of signed requests, which an `hmac` source needs to take any
 * @returns A middleware function compatible with Express/Fastify
 */
export function createWebhookMiddleware(
  channel: ChannelInstance,
  sourceConfig: ChannelWebhookSource,
  logger: FrontMcpLogger,
  claims?: SignedRequestClaims,
): (
  req: {
    body?: unknown;
    bodyBytes?: Uint8Array;
    headers?: Record<string, unknown>;
    method?: string;
    query?: unknown;
  },
  res: { status: (code: number) => { json: (body: unknown) => void }; json?: (body: unknown) => void },
) => Promise<void> {
  return async (req, res) => {
    // Normalize header keys to lowercase for consistent access
    const rawHeaders = req.headers ?? {};
    const normalizedHeaders: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
      normalizedHeaders[key.toLowerCase()] = value as string | string[] | undefined;
    }

    const payload: WebhookPayload = {
      body: req.body,
      rawBody: req.bodyBytes ?? (hasBody(normalizedHeaders) ? undefined : new Uint8Array()),
      headers: normalizedHeaders,
      method: req.method ?? 'POST',
      query: req.query as Record<string, string> | undefined,
    };

    logger.verbose(`Webhook received for channel "${channel.name}" at ${sourceConfig.path}`);

    // An hmac signature is over the raw bytes; verify decides for itself from rawBody
    if (sourceConfig.auth?.type === 'hmac' && payload.rawBody === undefined) {
      logger.warn(`Webhook of channel "${channel.name}" refused a body whose raw bytes the server did not keep`);
      res.status(415).json({ ok: false, error: 'Unsupported content type: send the body as JSON or a form' });
      return;
    }

    const refusal = await checkWebhookSender(sourceConfig, payload, claims, channel.name, logger);
    if (refusal) {
      logger.warn(`Webhook of channel "${channel.name}" refused a request: ${refusal}`);
      if (refusal === 'too many') res.status(429).json({ ok: false, error: 'Too many requests; retry later' });
      else if (refusal === 'unavailable')
        res.status(503).json({ ok: false, error: 'The request was not taken; sign it again and retry later' });
      else res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }

    try {
      // An HTTP trigger: the channel's handler calls tools on the 'http-trigger' surface.
      const notification = await runOnSurface('http-trigger', () => channel.handleEvent(payload));
      if (notification) {
        res.status(200).json({ ok: true, channel: channel.name });
      } else {
        res.status(200).json({ ok: true, channel: channel.name, skipped: true });
      }
    } catch (err) {
      logger.error(`Webhook handler failed for channel "${channel.name}"`, { error: err });
      res.status(500).json({ ok: false, error: 'Internal channel error' });
    }
  };
}

/**
 * Check a webhook request against the source's `auth`, then its `verify`: why it is refused, or nothing when both
 * let it through (or the source has neither). A signed request is claimed once its signature is right, before `verify`.
 */
export async function checkWebhookSender(
  source: Pick<ChannelWebhookSource, 'auth' | 'verify'>,
  request: ChannelWebhookRequest,
  claims: SignedRequestClaims | undefined,
  channelName: string,
  logger: FrontMcpLogger,
): Promise<ChannelWebhookRefusal | undefined> {
  const { auth, verify } = source;
  if (auth?.type === 'hmac') {
    if (!request.rawBody) return 'unsigned';
    // Without claims nothing tells a new request from one sent before
    if (!claims) return 'unavailable';
    const signed = { headers: request.headers, body: request.rawBody };
    const refusal = await claims.take({ kind: 'channel', name: channelName }, signed, auth.secret);
    if (refusal) return refusal;
  } else if (auth?.type === 'bearer') {
    const refusal = checkBearer(request.headers['authorization'], auth.secret);
    if (refusal) return refusal;
  }
  if (!verify) return undefined;
  try {
    return (await verify(request)) === true ? undefined : 'not verified';
  } catch (error) {
    logger.error(`Webhook verify of channel "${channelName}" failed`, { error });
    return 'not verified';
  }
}

// type-is's hasBody: a request with Transfer-Encoding or a non-zero Content-Length
function hasBody(headers: Record<string, string | string[] | undefined>): boolean {
  return headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0;
}

/** `Authorization: Bearer <secret>`, compared as SHA-256 digests in constant time. */
function checkBearer(header: string | string[] | undefined, secret: string): ChannelWebhookRefusal | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return 'unsigned';
  const token = parseBearerToken(value);
  if (token === undefined) return 'malformed';
  const presented = sha256(encoder.encode(token));
  return timingSafeEqual(presented, sha256(encoder.encode(secret))) ? undefined : 'bad secret';
}
