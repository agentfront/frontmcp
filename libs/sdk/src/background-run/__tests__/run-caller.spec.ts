import { FrontMcpContext } from '../../context';
import { extractMetadata } from '../../context/metadata.utils';
import { BackgroundRunNotStartedError } from '../../errors/background-run.errors';
import { type BackgroundRunAddress } from '../background-run.types';
import { callerOf, handedOverRun, tokenExpiryOf } from '../run-caller';

const ADDRESS: BackgroundRunAddress = {
  version: 1,
  kind: 'task',
  runId: 'task-1',
  owner: 'principal:alice',
  server: 'desk',
  scopeId: 'root',
  handOver: 1,
  startBy: 1_800_000_000_000,
};

const REQUEST_HEADERS = {
  authorization: 'Bearer the-access-token',
  cookie: 'sid=the-cookie',
  dpop: 'the-proof',
  'user-agent': 'spec-client/1.0',
  'content-type': 'application/json',
  accept: 'application/json',
  'x-api-key': 'the-api-key',
  'x-frontmcp-region': 'eu',
};

function contextOf(extra: Partial<ConstructorParameters<typeof FrontMcpContext>[0]> = {}): FrontMcpContext {
  return new FrontMcpContext({
    sessionId: 'anon:session-1',
    scopeId: 'root',
    authInfo: { token: 'the-access-token', user: { iss: 'https://idp', sub: 'alice' }, transport: {} } as never,
    metadata: extractMetadata(REQUEST_HEADERS),
    platformEnv: { SECRET_BINDING: 'the-binding' },
    ...extra,
  });
}

const secretBefore = process.env['MCP_SESSION_SECRET'];

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'run-caller-spec-secret-0123456789-0123';
});

afterEach(() => {
  if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secretBefore;
});

describe('the caller of a handed-over run', () => {
  it('is what a background run has of its request, and no other header, cookie, proof or binding', () => {
    const context = contextOf();
    context.set('answer-of-a-plugin', 'the-request-store');
    const run = handedOverRun(ADDRESS, context, {
      authInfo: { ...context.authInfo, sessionId: 'principal:alice' },
      surface: 'mcp',
      isRateLimitTaken: true,
    });

    const caller = callerOf(run);

    expect(caller).toEqual({
      request: {
        originId: context.originId,
        sessionId: 'anon:session-1',
        authInfo: { token: 'the-access-token', user: { iss: 'https://idp', sub: 'alice' } },
        traceContext: context.traceContext,
        metadata: {
          userAgent: 'spec-client/1.0',
          contentType: 'application/json',
          accept: 'application/json',
          customHeaders: { 'x-frontmcp-region': 'eu' },
        },
      },
      skillsOnly: false,
      isGlobalRateLimitTaken: false,
      call: {
        authInfo: {
          token: 'the-access-token',
          user: { iss: 'https://idp', sub: 'alice' },
          sessionId: 'principal:alice',
        },
        surface: 'mcp',
        isRateLimitTaken: true,
      },
    });
    const text = JSON.stringify(caller);
    for (const left of ['the-cookie', 'the-proof', 'the-api-key', 'the-binding', 'the-request-store', 'Bearer']) {
      expect(text).not.toContain(left);
    }
  });

  it.each([
    ['version', 2],
    ['kind', 'job'],
    ['runId', 'task-2'],
    ['owner', 'principal:bob'],
    ['server', 'other-desk'],
    ['scopeId', 'other-app'],
    ['handOver', 2],
    ['startBy', ADDRESS.startBy + 1],
  ])('cannot be read for another %s', (field, value) => {
    const run = handedOverRun(ADDRESS, contextOf(), {});

    expect(callerOf(run)).toBeDefined();
    expect(callerOf({ ...run, [field]: value } as never)).toBeUndefined();
  });

  it('is refused over the limit, and while its request is not verified', () => {
    const large = contextOf({ metadata: { userAgent: 'a'.repeat(300_000), customHeaders: {} } });
    expect(() => handedOverRun(ADDRESS, large, {})).toThrow('at most 262144 fit');

    const unverified = contextOf({ unverifiedRequest: { method: 'POST' } });
    expect(() => handedOverRun(ADDRESS, unverified, {})).toThrow(BackgroundRunNotStartedError);
  });

  it('names when its access token expires', () => {
    expect(tokenExpiryOf({ expiresAt: 1_800_000_000 })).toBe(1_800_000_000_000);
    expect(tokenExpiryOf({})).toBeUndefined();
    expect(tokenExpiryOf(undefined)).toBeUndefined();
  });
});
