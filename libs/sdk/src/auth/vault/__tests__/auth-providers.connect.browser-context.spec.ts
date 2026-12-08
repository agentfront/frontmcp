/**
 * On a runtime without native AsyncContext (a browser build), a request runs in its turn and its context is readable
 * only while it holds that turn. The confirmation-code form of an in-memory client is sent by a flow that reads the
 * request context after it awaits, so the form is shown inside the request's turn (#1849).
 */
import 'reflect-metadata';

import { AsyncLocalStorage, MemoryStorageAdapter, runRequestExclusive } from '@frontmcp/utils';

import type { FrontMcpContext } from '../../../context/frontmcp-context';
import { AuthProvidersConnect, type AuthProvidersConnectOptions } from '../auth-providers.connect';

jest.mock('#async-context', () => jest.requireActual('../../../../../utils/src/async-context/browser-async-context'));

describe('showing a confirmation code to an in-memory client on a runtime without AsyncContext', () => {
  it('sends the form while the request context is still readable, and reports the accepted answer', async () => {
    const requestContext = new AsyncLocalStorage<{ sessionId: string }>();
    const seen: Array<string | undefined> = [];
    // Like the elicitation:request flow: it reads the request context after an await
    const elicit = jest.fn(async () => {
      await Promise.resolve();
      seen.push(requestContext.getStore()?.sessionId);
      if (!requestContext.getStore()) throw new Error('no request context');
      return { status: 'accept' };
    });
    const connect = new AuthProvidersConnect({
      storage: new MemoryStorageAdapter(),
      logger: { warn: jest.fn() },
    } as unknown as AuthProvidersConnectOptions);
    const ctx = {
      getMrtrExchange: () => undefined,
      transport: { supportsElicit: true, elicit },
    } as unknown as FrontMcpContext;
    const page = { provider: 'crm', toolId: 'crm_contact', code: 'K7QM-2XRA', key: 'connect-code-crm-1' };

    const shown = await runRequestExclusive(() =>
      requestContext.run({ sessionId: 's1' }, () => connect.showConfirmationCode(ctx, page)),
    );

    expect(shown).toBe(true);
    expect(seen).toEqual(['s1']);
  });
});
