/** Records kept before users were named with their issuer: none of them belongs to a user named so now. */
import 'reflect-metadata';

import { createMemoryStorage, sha256Hex, type RootStorage } from '@frontmcp/utils';

import { approvalUserId, resolveApprovalIdentity, type ApprovalIdentity } from '../approval.identity';
import { pendingRequestKey } from '../external/approval-decisions';
import { createApprovalService } from '../services/approval.service';
import { ApprovalStorageStore } from '../stores/approval-storage.store';
import { ApprovalScope, ApprovalState, type ApprovalRecord } from '../types';

const PARTNER_ISSUER = 'https://partner.example.com';
const SUBJECT = '1001';
const TOOL_ID = 'ops:deploy_service';
const VERIFIED_SESSION = 'session-9';

/** The partner issuer's user 1001, now named `issuer-principal:<partner>:1001`. */
const PARTNER_USER_ID = approvalUserId(SUBJECT, { principalIssuer: PARTNER_ISSUER });
/** The session id a call without a session of a subject spelled like that partner id had before. */
const EARLIER_STATELESS_SESSION = `stateless-user:${PARTNER_USER_ID}`;

/** An id as the store has encoded it in keys since 1.12.1. */
function encoded(id: string): string {
  return id.replace(/%/g, '%25').replace(/:/g, '%3A');
}

function partnerCaller(sessionId?: string): ApprovalIdentity {
  return resolveApprovalIdentity({
    verifiedSessionId: sessionId,
    authInfo: { clientId: SUBJECT, extra: { principalIssuer: PARTNER_ISSUER } },
  });
}

/** Each key and record an own-issuer subject equal to `PARTNER_USER_ID` got before, by how it was granted. */
const EARLIER_RECORDS: Array<[string, string, Partial<ApprovalRecord>]> = [
  ['an "always allow"', `user:${encoded(PARTNER_USER_ID)}`, { scope: ApprovalScope.USER, userId: PARTNER_USER_ID }],
  [
    'an "always allow" kept up to 1.12.0',
    `user:${PARTNER_USER_ID}`,
    { scope: ApprovalScope.USER, userId: PARTNER_USER_ID },
  ],
  [
    'a session grant without a session',
    `session:${encoded(EARLIER_STATELESS_SESSION)}`,
    { scope: ApprovalScope.SESSION, sessionId: EARLIER_STATELESS_SESSION },
  ],
  [
    'a time-limited grant without a session',
    `session:${encoded(EARLIER_STATELESS_SESSION)}:user:${encoded(PARTNER_USER_ID)}:scope:time_limited`,
    { scope: ApprovalScope.TIME_LIMITED, sessionId: EARLIER_STATELESS_SESSION, userId: PARTNER_USER_ID },
  ],
  [
    'a time-limited grant in a session',
    `session:${VERIFIED_SESSION}:user:${encoded(PARTNER_USER_ID)}:scope:time_limited`,
    { scope: ApprovalScope.TIME_LIMITED, sessionId: VERIFIED_SESSION, userId: PARTNER_USER_ID },
  ],
  [
    'an external decision in a session',
    `session:${VERIFIED_SESSION}:user:${encoded(PARTNER_USER_ID)}`,
    { scope: ApprovalScope.SESSION, sessionId: VERIFIED_SESSION, userId: PARTNER_USER_ID },
  ],
];

describe('approvals kept before users were named with their issuer', () => {
  let storage: RootStorage;
  let store: ApprovalStorageStore;

  /** Writes `record` under `key` in `namespace`, as an earlier version of the store wrote it. */
  const keepEarlier = async (key: string, record: Partial<ApprovalRecord>, namespace = 'approval') =>
    storage.namespace(namespace).set(
      `${TOOL_ID}:${key}`,
      JSON.stringify({
        toolId: TOOL_ID,
        state: ApprovalState.APPROVED,
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        grantedBy: { source: 'user' },
        ...record,
      }),
    );

  const serviceOf = ({ sessionId, userId }: ApprovalIdentity) => createApprovalService(store, sessionId, userId);

  beforeEach(async () => {
    storage = createMemoryStorage();
    await storage.connect();
    store = new ApprovalStorageStore({ storageInstance: storage, cleanupIntervalSeconds: 0 });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
  });

  it.each(EARLIER_RECORDS)(
    'does not give the partner user %s of the subject spelled like its id',
    async (_, key, record) => {
      await keepEarlier(key, record);

      for (const caller of [partnerCaller(), partnerCaller(VERIFIED_SESSION)]) {
        await expect(store.getApprovals(TOOL_ID, caller.sessionId, caller.userId)).resolves.toEqual([]);
        await expect(serviceOf(caller).isApproved(TOOL_ID)).resolves.toBe(false);
      }
    },
  );

  it('does not list a record of that subject among the partner user’s approvals', async () => {
    await keepEarlier(`user:${encoded(PARTNER_USER_ID)}`, { scope: ApprovalScope.USER, userId: PARTNER_USER_ID });
    const partner = serviceOf(partnerCaller());

    await expect(partner.getUserApprovals()).resolves.toEqual([]);
    await expect(partner.queryApprovals({ toolId: TOOL_ID })).resolves.toEqual([]);
  });

  it('does not show a revocation of that subject to the partner user', async () => {
    const revoked = { scope: ApprovalScope.USER, userId: PARTNER_USER_ID, revokedAt: Date.now() };
    await keepEarlier(`user:${encoded(PARTNER_USER_ID)}`, revoked, 'approval-revoked');

    await expect(serviceOf(partnerCaller()).getRevocations(TOOL_ID)).resolves.toEqual([]);
  });

  it('leaves a record of that subject in place when the partner user’s approvals are revoked', async () => {
    const key = `user:${encoded(PARTNER_USER_ID)}`;
    await keepEarlier(key, { scope: ApprovalScope.USER, userId: PARTNER_USER_ID });

    await expect(store.revokeApproval({ toolId: TOOL_ID, userId: PARTNER_USER_ID })).resolves.toBe(false);
    await expect(storage.namespace('approval').get(`${TOOL_ID}:${key}`)).resolves.not.toBeNull();
  });

  it('keeps the partner user’s own grants, under keys no earlier record has', async () => {
    const partner = partnerCaller();
    await serviceOf(partner).grantUserApproval(TOOL_ID);
    await serviceOf(partner).grantSessionApproval(TOOL_ID);

    await expect(serviceOf(partner).isApproved(TOOL_ID)).resolves.toBe(true);
    await expect(serviceOf(partner).getUserApprovals()).resolves.toHaveLength(1);
    const keys = await storage.namespace('approval').keys('*');
    expect(keys.sort()).toEqual([
      `${TOOL_ID}:caller:${encoded(PARTNER_USER_ID)}`,
      `${TOOL_ID}:session:${encoded(`stateless-caller:${PARTNER_USER_ID}`)}`,
    ]);
  });

  it('does not give an own-issuer subject spelled like a qualified id the record of the subject it is named as', async () => {
    const own = resolveApprovalIdentity({
      verifiedSessionId: undefined,
      authInfo: { clientId: `principal:${SUBJECT}` },
    });
    await keepEarlier(`user:${encoded(own.userId ?? '')}`, { scope: ApprovalScope.USER, userId: own.userId });

    expect(own.userId).toBe(`principal:principal:${SUBJECT}`);
    await expect(serviceOf(own).isApproved(TOOL_ID)).resolves.toBe(false);
  });

  it('still reads what an own-issuer subject kept before', async () => {
    const own = resolveApprovalIdentity({ verifiedSessionId: undefined, authInfo: { clientId: SUBJECT } });
    await keepEarlier(`user:${SUBJECT}`, { scope: ApprovalScope.USER, userId: SUBJECT });
    await keepEarlier(`session:${encoded(`stateless-user:${SUBJECT}`)}`, {
      scope: ApprovalScope.SESSION,
      sessionId: `stateless-user:${SUBJECT}`,
    });

    expect(own).toEqual({ sessionId: `stateless-user:${SUBJECT}`, userId: SUBJECT });
    await expect(store.getApprovals(TOOL_ID, own.sessionId, own.userId)).resolves.toHaveLength(2);
  });

  it('gives the partner user’s pending review another request id than that subject’s had', () => {
    for (const sessionId of [EARLIER_STATELESS_SESSION, VERIFIED_SESSION]) {
      const earlierRequestId = sha256Hex(JSON.stringify([TOOL_ID, sessionId, PARTNER_USER_ID]));
      const partner = partnerCaller(sessionId === VERIFIED_SESSION ? VERIFIED_SESSION : undefined);

      expect(pendingRequestKey({ toolId: TOOL_ID, ...partner })).not.toBe(earlierRequestId);
    }
    const own = resolveApprovalIdentity({ verifiedSessionId: VERIFIED_SESSION, authInfo: { clientId: SUBJECT } });
    expect(pendingRequestKey({ toolId: TOOL_ID, ...own })).toBe(
      sha256Hex(JSON.stringify([TOOL_ID, VERIFIED_SESSION, SUBJECT])),
    );
  });
});
