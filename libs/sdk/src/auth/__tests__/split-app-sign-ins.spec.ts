/**
 * On a server whose apps sign users in in more than one way, what is kept per caller names a user with the issuer of the
 * app's sign-in; the claims, the subject and the rules of the app read them as before.
 */
import 'reflect-metadata';

import {
  createTestJwtIssuer,
  rpc20260728,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { buildPartitionContext } from '../../common/utils/guard.utils';
import { directAuthInfo } from '../../direct/direct-auth-info';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createServerFetchHandler } from '../../transport/web-fetch-handler';
import { principalScopeIdentity } from '../session-scope-identity';

@Tool({
  name: 'whoami',
  inputSchema: {},
  authorities: { attributes: { conditions: [{ path: 'user.sub', op: 'in', value: ['ana'] }] } },
})
class WhoAmITool extends ToolContext {
  async execute() {
    const { authInfo } = this.context;
    return {
      sub: this.auth.user.sub,
      identity: principalScopeIdentity(authInfo) ?? null,
      limitedAs: buildPartitionContext({ authInfo } as never)?.userId ?? null,
      signInIssuer: authInfo.extra?.['signInIssuer'] ?? null,
    };
  }
}

const instances: FrontMcpInstance[] = [];
let workforce: TestJwtIssuer;
let partners: TestJwtIssuer;

beforeAll(async () => {
  workforce = await createTestJwtIssuer('https://login.workforce.example');
  partners = await createTestJwtIssuer('https://id.partners.example');
});

afterAll(async () => {
  await Promise.all(instances.map((instance) => instance.disposeScopes()));
});

const signedInBy = ({ issuer, jwks }: TestJwtIssuer) => ({
  mode: 'transparent',
  provider: issuer,
  providerConfig: { jwks },
  requireAudience: false,
});

async function splitServer(deskAuth: unknown, payrollAuth: unknown) {
  @App({ id: 'desk', name: 'Desk', auth: deskAuth } as never)
  class DeskApp {}

  @App({ id: 'payroll', name: 'Payroll', auth: payrollAuth } as never)
  class PayrollApp {}

  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'gateway', version: '1.0.0' },
    apps: [DeskApp, PayrollApp],
    splitByApp: true,
    tools: [WhoAmITool],
    authorities: {},
    logging: { level: LogLevel.Off },
  } as unknown as FrontMcpConfigInput);
  instances.push(instance);
  const handler = createServerFetchHandler(instance.getPrimaryScope() as Scope, instance.getScopes() as Scope[]);
  const whoami = async (app: 'desk' | 'payroll', token?: string) => {
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    const params = { name: 'whoami', arguments: {} };
    const { message } = await rpc20260728(handler, 'tools/call', params, { path: `/${app}`, headers });
    return (message.result as { structuredContent?: unknown }).structuredContent;
  };
  return { whoami, scopeOf: (id: string) => instance.getScopes().find((scope) => scope.id === id) as Scope };
}

describe('a server whose apps sign users in with providers of their own', () => {
  it("names the caller's issuer in what is kept per caller, and the subject alone to the tool", async () => {
    const { whoami } = await splitServer(signedInBy(workforce), signedInBy(partners));

    await expect(whoami('desk', await workforce.sign({}, 'ana'))).resolves.toEqual({
      sub: 'ana',
      identity: 'issuer-principal:https%3A%2F%2Flogin.workforce.example:ana',
      limitedAs: 'issuer-principal:https%3A%2F%2Flogin.workforce.example:ana',
      signInIssuer: 'https://login.workforce.example',
    });
  });

  it('names an in-process caller of an app as its requests over HTTP do, and no issuer for one without a user', async () => {
    const { scopeOf } = await splitServer(signedInBy(workforce), signedInBy(partners));

    expect(principalScopeIdentity(directAuthInfo(scopeOf('desk'), { user: { sub: 'ana' } }, 's-1'))).toBe(
      'issuer-principal:https%3A%2F%2Flogin.workforce.example:ana',
    );
    expect(directAuthInfo(scopeOf('desk'), undefined, 's-2').extra).not.toHaveProperty('signInIssuer');
    // A user in `extra` alone is named like one with an empty `user` beside it
    for (const [user, userId] of [
      [undefined, 'ana'],
      [{}, 'ana'],
      [{ sub: 'ana' }, 'anon:1'],
    ] as const) {
      const caller = directAuthInfo(scopeOf('desk'), { user, extra: { userId } }, 's-1');
      expect(principalScopeIdentity(caller)).toBe('issuer-principal:https%3A%2F%2Flogin.workforce.example:ana');
    }
    // One without a value is none
    for (const signInIssuer of [undefined, '']) {
      const { extra } = directAuthInfo(scopeOf('desk'), { user: { sub: 'ada' }, extra: { signInIssuer } }, 's-3');
      expect(extra['signInIssuer']).toBe('https://login.workforce.example');
    }
  });
});

describe('a server with one sign-in', () => {
  it.each([
    ['every app signs users in with one provider', () => [signedInBy(workforce), signedInBy(workforce)]],
    ['the other app is public', () => [signedInBy(workforce), { mode: 'public' }]],
  ])('names the caller by the subject alone when %s', async (_label, auths) => {
    const [desk, payroll] = auths();
    const { whoami, scopeOf } = await splitServer(desk, payroll);

    await expect(whoami('desk', await workforce.sign({}, 'ana'))).resolves.toEqual({
      sub: 'ana',
      identity: 'principal:ana',
      limitedAs: 'ana',
      signInIssuer: null,
    });
    expect(scopeOf('desk').signInIssuer).toBeUndefined();
  });
});
