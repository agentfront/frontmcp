import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createMockScopeEntry,
  createOAuthInput,
  createValidOAuthRequest,
  runFlowStages,
} from '../../../__test-utils__';
import {
  HttpHtmlSchema,
  httpInputSchema,
  HttpRedirectSchema,
  HttpTextSchema,
  type FlowMetadata,
} from '../../../common';
import OauthAuthorizeFlow from '../oauth.authorize.flow';

function authorizeMetadata(): FlowMetadata<'oauth:authorize'> {
  return {
    name: 'oauth:authorize',
    plan: {
      pre: ['parseInput', 'validateInput', 'checkIfAuthorized'],
      execute: ['prepareAuthorizationRequest', 'buildAuthorizeOutput'],
      post: ['validateOutput'],
    },
    inputSchema: httpInputSchema,
    outputSchema: z.union([HttpRedirectSchema, HttpTextSchema, HttpHtmlSchema]),
    access: 'public',
    middleware: { method: 'GET', path: '/oauth/authorize' },
  } as FlowMetadata<'oauth:authorize'>;
}

const STAGES = ['parseInput', 'validateInput', 'checkIfAuthorized', 'prepareAuthorizationRequest'] as const;

const LONG = 'x'.repeat(4_000);
const LONGEST_LINE = 1_200;

/** Every line the authorize flow logs for these parameters, on a server that allows one client, one address and one scope. */
async function linesFor(params: Record<string, string>): Promise<string[]> {
  const scope = createMockScopeEntry({ auth: { mode: 'local', allowedScopes: ['openid'] } as never });
  const allowed = { ...createValidOAuthRequest() };
  const dcrClientRegistry = {
    get: () => undefined,
    requireRegisteredClients: false,
    hasRedirectAllowlist: () => true,
    isRedirectUriAllowed: (uri: string) => uri === allowed.redirect_uri,
    hasClientIdAllowlist: () => true,
    isClientIdAllowed: (clientId: string) => clientId === allowed.client_id,
  };
  Object.defineProperty(scope.auth, 'dcrClientRegistry', { value: dcrClientRegistry, configurable: true });
  const lines: string[] = [];
  const keep = (message: unknown) => void lines.push(String(message));
  Object.assign(scope.logger, { info: keep, warn: keep, error: keep, debug: keep, child: () => scope.logger });
  const input = createOAuthInput({ ...allowed, ...params } as never);
  const flow = new OauthAuthorizeFlow(authorizeMetadata(), input, scope, jest.fn(), new Map());
  await runFlowStages(flow, [...STAGES]);
  return lines;
}

describe('OAuth Authorize Flow: what a log line shows of the request', () => {
  it.each([
    ['a scope that is not granted', { scope: `openid ${LONG}` }, 'not granting scope'],
    ['an address outside the allowlist', { redirect_uri: `https://app.example.com/${LONG}` }, 'allowlist rejection'],
    ['a client outside the allowlist', { client_id: LONG }, 'allowlist rejection'],
  ])('is the start of %s', async (_label, params, line) => {
    const lines = await linesFor(params);

    expect(lines.join('\n')).toContain(line);
    expect(Math.max(...lines.map((logged) => logged.length))).toBeLessThan(LONGEST_LINE);
  });
});
