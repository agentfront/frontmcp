/** OAuth callback: remembered consent in a `ConsentStore` of the host that was written before records named a destination. */
import 'reflect-metadata';

import {
  consentRecordKey,
  consentRecordOwner,
  generatePkceChallenge,
  isConsentRecordOf,
  type ConsentStore,
  type RememberedConsentRecord,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { bindSignin, signinCookie } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { HttpHtmlSchema, httpInputSchema, HttpRedirectSchema, type FlowMetadata } from '../../../common';
import OauthCallbackFlow from '../oauth.callback.flow';

const APP = 'https://app.example.com/cb';
const BETA = 'https://beta.example.com/cb';
const CALLBACK_METADATA = {
  name: 'oauth:callback',
  plan: { pre: ['parseInput', 'validatePendingAuth'], execute: ['redirectToClient'] },
  inputSchema: httpInputSchema,
  outputSchema: z.union([HttpRedirectSchema, HttpHtmlSchema]),
  access: 'public',
  middleware: { method: 'GET', path: '/oauth/callback' },
} as FlowMetadata<'oauth:callback'>;

/** A store with the two-argument `get()` and `delete()`; `keep` is what its table holds of a record. */
class HostConsentStore implements ConsentStore {
  private readonly rows = new Map<string, RememberedConsentRecord>();

  constructor(private readonly keep: (record: RememberedConsentRecord) => RememberedConsentRecord) {}

  async get(user: UserStoreOwner, clientId: string) {
    const record = this.rows.get(consentRecordKey(user, clientId));
    return record && isConsentRecordOf(record, user, clientId) ? record : null;
  }

  async set(record: RememberedConsentRecord) {
    this.rows.set(consentRecordKey(consentRecordOwner(record), record.clientId), this.keep(record));
  }

  async delete(user: UserStoreOwner, clientId: string) {
    this.rows.delete(consentRecordKey(user, clientId));
  }
}

function serverWith(consentStore: ConsentStore) {
  const scope = createMockScopeEntry({
    auth: { mode: 'local', requireEmail: false, consent: { enabled: true } } as never,
    apps: [{ id: 'notes', name: 'Notes' }],
    tools: [{ id: 'notes:list', name: 'List Notes', description: 'List notes' }],
  });
  Object.assign(scope.auth, { consentStore });

  return async function signIn(redirectUri: string, answer: Record<string, string> = {}) {
    const store = (scope.auth as any).authorizationStore;
    const pending = store.createPendingRecord({
      clientId: 'local-client',
      redirectUri,
      scopes: ['openid'],
      pkce: generatePkceChallenge('a'.repeat(64)),
      consent: { enabled: true, availableToolIds: ['notes:list'], consentCompleted: false },
    });
    await store.storePendingAuthorization(bindSignin(pending, pending.id));
    const request = createMockHttpRequest({
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pending.id, email: 'user@example.com', ...answer },
      headers: { cookie: signinCookie(pending.id) },
    });
    const flow = new OauthCallbackFlow(CALLBACK_METADATA, request as never, scope as never, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
    return output === undefined ? 'goes on' : 'asks';
  };
}

const APPROVED = { consent_submitted: '1', tools: 'notes:list' };

describe('a consent store of the host that knows no destination', () => {
  it('that keeps the whole record remembers the consent, for the host it was given for', async () => {
    const signIn = serverWith(new HostConsentStore((record) => ({ ...record })));
    expect(await signIn(APP)).toBe('asks');
    expect(await signIn(APP, APPROVED)).toBe('goes on');

    expect(await signIn(APP)).toBe('goes on');
    expect(await signIn(BETA)).toBe('asks');
  });

  it('that keeps only the fields it knows remembers the consent, as before', async () => {
    const signIn = serverWith(new HostConsentStore(({ destination: _unknown, ...known }) => known));
    expect(await signIn(APP)).toBe('asks');
    expect(await signIn(APP, APPROVED)).toBe('goes on');

    expect(await signIn(APP)).toBe('goes on');
  });
});
