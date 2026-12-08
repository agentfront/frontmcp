/**
 * `ApprovalStorageStore` and the 1.x tool ids: approvals and denials stored under `billing:refund` keep applying to
 * `billing.refund` after the upgrade to 2.0, for the caller they were stored for only, and new records are written
 * under the 2.0 id. The fallback goes in 3.0.
 */
import 'reflect-metadata';

import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { ApprovalStorageStore, legacyToolIdOf } from '../stores/approval-storage.store';
import { ApprovalScope, ApprovalState, type ApprovalRecord } from '../types';

const TOOL_ID = 'billing.refund';
const LEGACY_TOOL_ID = 'billing:refund';

describe('ApprovalStorageStore 1.x tool ids', () => {
  let storage: RootStorage;
  let store: ApprovalStorageStore;

  /** A record as 1.x stored it: under the `owner:name` id, in the key and in the record. */
  const storeLegacy = async (keySuffix: string, record: Partial<ApprovalRecord> = {}) =>
    storage.namespace('approval').set(
      `${LEGACY_TOOL_ID}:${keySuffix}`,
      JSON.stringify({
        toolId: LEGACY_TOOL_ID,
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
        ...record,
      }),
    );

  beforeEach(async () => {
    storage = createMemoryStorage();
    await storage.connect();
    store = new ApprovalStorageStore({ storageInstance: storage, cleanupIntervalSeconds: 0 });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
  });

  it('gives the 1.x id of an owner-prefixed id: the first "." becomes ":"', () => {
    expect(legacyToolIdOf('billing.refund')).toBe('billing:refund');
    expect(legacyToolIdOf('status.get.status')).toBe('status:get.status');
    expect(legacyToolIdOf('refund')).toBeUndefined();
  });

  it('reads an approval stored under the 1.x id', async () => {
    await storeLegacy('session:s1', { sessionId: 's1' });

    const records = await store.getApprovals(TOOL_ID, 's1');

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ toolId: LEGACY_TOOL_ID, sessionId: 's1', state: ApprovalState.APPROVED });
    await expect(store.isApproved(TOOL_ID, 's1')).resolves.toBe(true);
  });

  it('keeps applying a 1.x denial when only another scope has a 2.0 record', async () => {
    await storeLegacy('session:s1', { sessionId: 's1', state: ApprovalState.DENIED });
    await store.grantApproval({ toolId: TOOL_ID, scope: ApprovalScope.USER, userId: 'u1' });

    const record = await store.getApproval(TOOL_ID, 's1', 'u1');

    expect(record).toMatchObject({ toolId: LEGACY_TOOL_ID, state: ApprovalState.DENIED });
    await expect(store.isApproved(TOOL_ID, 's1', 'u1')).resolves.toBe(false);
  });

  it('reads the 2.0 record alone when one is stored for the same owner', async () => {
    await storeLegacy('session:s1', { sessionId: 's1', state: ApprovalState.DENIED });
    await store.grantApproval({ toolId: TOOL_ID, scope: ApprovalScope.SESSION, sessionId: 's1' });

    const records = await store.getApprovals(TOOL_ID, 's1');

    expect(records).toEqual([expect.objectContaining({ toolId: TOOL_ID, state: ApprovalState.APPROVED })]);
  });

  it('ignores a 1.x record that names another caller than its key', async () => {
    await storeLegacy('session:s1', { sessionId: 's2' });

    await expect(store.getApprovals(TOOL_ID, 's1')).resolves.toEqual([]);
  });

  it('ignores a record under the 1.x key that names another tool', async () => {
    await storeLegacy('session:s1', { sessionId: 's1', toolId: 'billing:other' });
    await storeLegacy('session:s2', { sessionId: 's2', toolId: TOOL_ID });

    await expect(store.getApprovals(TOOL_ID, 's1')).resolves.toEqual([]);
    await expect(store.getApprovals(TOOL_ID, 's2')).resolves.toEqual([]);
  });

  it('reads no 1.x record for an id without an owner', async () => {
    await storage.namespace('approval').set(
      'refund:session:s1',
      JSON.stringify({
        toolId: 'refund',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
        sessionId: 's1',
      }),
    );

    await expect(store.getApprovals('refund', 's1')).resolves.toHaveLength(1);
    await expect(store.getApprovals('billing.refund', 's1')).resolves.toEqual([]);
  });

  it('writes new records under the 2.0 id only', async () => {
    await store.grantApproval({ toolId: TOOL_ID, scope: ApprovalScope.SESSION, sessionId: 's1' });

    await expect(storage.namespace('approval').keys('*')).resolves.toEqual([`${TOOL_ID}:session:s1`]);
  });

  it('uses up a 1.x approval once', async () => {
    await storeLegacy('session:s1', { sessionId: 's1' });
    const [record] = await store.getApprovals(TOOL_ID, 's1');

    await expect(store.consumeApproval(record, 's1')).resolves.toBe(true);
    await expect(store.consumeApproval(record, 's1')).resolves.toBe(false);
    await expect(store.getApprovals(TOOL_ID, 's1')).resolves.toEqual([]);
  });

  it('revokes 1.x approvals with the 2.0 id, and lists the revocation', async () => {
    await storeLegacy('session:s1', { sessionId: 's1' });
    await storeLegacy('session:s2', { sessionId: 's2' });

    await expect(store.revokeApproval({ toolId: TOOL_ID, sessionId: 's1' })).resolves.toBe(true);

    await expect(store.getApprovals(TOOL_ID, 's1')).resolves.toEqual([]);
    await expect(store.getApprovals(TOOL_ID, 's2')).resolves.toHaveLength(1);
    const revocations = await store.getRevocations(TOOL_ID, 's1');
    expect(revocations).toEqual([expect.objectContaining({ toolId: LEGACY_TOOL_ID, sessionId: 's1' })]);
    expect(revocations[0].revokedAt).toEqual(expect.any(Number));
  });

  it('keeps a 1.x denial when the approvals of the tool are revoked', async () => {
    await storeLegacy('session:s1', { sessionId: 's1', state: ApprovalState.DENIED });

    await expect(store.revokeApproval({ toolId: TOOL_ID, sessionId: 's1' })).resolves.toBe(false);
    await expect(store.getApproval(TOOL_ID, 's1')).resolves.toMatchObject({ state: ApprovalState.DENIED });
  });
});
