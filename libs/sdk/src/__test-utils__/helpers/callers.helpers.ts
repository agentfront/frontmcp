/// <reference types="jest" />
/** Callers with tokens of their own, and a tool that says whose request it runs in. */
import { DpopKey } from '@frontmcp/auth';

import { Provider, ProviderScope, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { createTestJwtIssuer } from './mcp-20260728.helpers';

/** What a request says of itself. */
export interface SeenRequest {
  /** The caller's subject; `'nobody'` for an anonymous one. */
  caller: string;
  client?: string;
  sessionId: string;
  requestId: string;
  traceId: string;
  /** Which `RequestCounter` the request has: another one for each request, or for each session. */
  counter: number;
}

let countersBuilt = 0;

/** A provider that keeps a value for as long as the request it was built for. */
@Provider({ name: 'RequestCounter', scope: ProviderScope.CONTEXT })
export class RequestCounter {
  readonly number = ++countersBuilt;
}

@Tool({ name: 'seen_request', inputSchema: {} })
export class SeenRequestTool extends ToolContext {
  async execute(): Promise<SeenRequest> {
    // Awaited first: what is read next is read after the work of another request had its chance
    await new Promise((resolve) => setTimeout(resolve, 2));
    return {
      caller: this.auth.isAnonymous ? 'nobody' : this.auth.user.sub,
      client: this.context.metadata.userAgent,
      sessionId: this.context.sessionId,
      requestId: this.context.requestId,
      traceId: this.context.traceContext.traceId,
      counter: this.get(RequestCounter).number,
    };
  }
}

/** The request `callTool()` of a context runs its tools in. */
export async function seenRequest(context: Pick<ToolContext, 'callTool'>): Promise<SeenRequest> {
  const { structuredContent } = await context.callTool('seen_request', {});
  return structuredContent as unknown as SeenRequest;
}

export interface TestCallers {
  auth: FrontMcpConfigInput['auth'];
  /** The headers of a caller's requests: its token, and a `user-agent` that names it too. */
  headersOf(name: string): Record<string, string>;
  /** The headers of a caller's `GET` of `url` with a token bound to a key, whose DPoP proof is good for one use. */
  singleUseHeadersOf(name: string, url: string): Promise<Record<string, string>>;
}

/** A server's `auth` that admits anonymous callers, and those with a token of `names`, which carries `roles`. */
export async function createTestCallers(
  names: readonly string[],
  roles: Record<string, string[]> = {},
): Promise<TestCallers> {
  const idp = await createTestJwtIssuer('https://idp.callers.example');
  const headers = new Map<string, Record<string, string>>();
  for (const name of names) {
    const token = await idp.sign({ roles: roles[name] ?? [] }, name);
    headers.set(name, { authorization: `Bearer ${token}`, 'user-agent': `${name}-app/1.0` });
  }
  return {
    auth: {
      mode: 'transparent',
      provider: idp.issuer,
      requireAudience: false,
      providerConfig: { jwks: idp.jwks },
      dpop: {},
    } as FrontMcpConfigInput['auth'],
    headersOf: (name) => headers.get(name) ?? { 'user-agent': `${name}-app/1.0` },
    singleUseHeadersOf: async (name, url) => {
      const key = await DpopKey.generate();
      const token = await idp.sign({ roles: roles[name] ?? [], cnf: { jkt: key.thumbprint } }, name);
      const dpop = await key.proof('GET', url, { accessToken: token });
      return { authorization: `DPoP ${token}`, dpop, 'user-agent': `${name}-app/1.0` };
    },
  };
}
