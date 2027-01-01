// Where the use of an assertion, and of a link that works once, is recorded, chosen when the server starts.
import { MemoryStorageAdapter, randomUUID, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import { claimWagKey, type WagStore } from './wag/wag.store';

/** A configuration of assertion grants, client assertions or links that work once the server refuses to start with. */
export class AssertionGrantStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertionGrantStartupError';
  }
}

/** Where used assertions are recorded, and the deployment the server runs in. */
export interface AssertionReplayStoreSetup {
  /** The persistent token storage, when one is configured. */
  persistent: StorageAdapter | undefined;
  /** Whether each instance may record used assertions itself. */
  allowPerInstanceReplay: boolean;
  /** The option that says so, for the messages. @default 'auth.assertionGrants.allowPerInstanceReplay' */
  option?: 'auth.assertionGrants.allowPerInstanceReplay' | 'auth.clientAssertions.allowPerInstanceReplay';
  /** `getRuntimeContext().deployment`. */
  deployment: string;
  logger: AuthLogger;
  /** A dedicated in-memory store, closed with the server. */
  createMemory: () => Promise<StorageAdapter>;
}

/**
 * Probe the token storage with one conditional write, and choose the store that records which assertions (`jti`) were
 * used: every assertion is taken once, so all instances have to see the record.
 * @throws AssertionGrantStartupError when the storage records a use per instance and `allowPerInstanceReplay` is off
 */
export async function prepareAssertionReplayStore(setup: AssertionReplayStoreSetup): Promise<StorageAdapter> {
  const { persistent, allowPerInstanceReplay, deployment, logger } = setup;
  const { option = 'auth.assertionGrants.allowPerInstanceReplay' } = setup;
  const candidate = persistent ?? (await setup.createMemory());
  if (!(await hasConditionalWrite(candidate))) return recordPerInstance({ ...setup, option }, 'used assertions (jti)');
  const inMemory = persistent === undefined || persistent instanceof MemoryStorageAdapter;
  if (!inMemory) return candidate;
  const multiInstance = deployment === 'distributed' || deployment === 'serverless';
  if (multiInstance && !allowPerInstanceReplay) {
    throw new AssertionGrantStartupError(
      `Used assertions (jti) would be recorded in memory in a ${deployment} deployment, once per instance; use Redis ` +
        `or SQLite token storage, or set ${option}: true`,
    );
  }
  logger.warn(
    multiInstance
      ? `${option}: used assertions (jti) are recorded in memory in a ${deployment} deployment, once per instance`
      : `Used assertions (jti) are recorded in memory (deployment: ${deployment}); configure Redis or SQLite token storage before running more than one instance`,
  );
  return candidate;
}

/** Where what works once is recorded, on a server with a persistent token storage. */
export type SingleUseStoreSetup = Pick<
  AssertionReplayStoreSetup,
  'allowPerInstanceReplay' | 'logger' | 'createMemory'
> & {
  persistent: StorageAdapter;
};

/**
 * Probe the token storage with one conditional write, and choose the store that records the use of what works once:
 * connect links and their attempts, "authorize this app" links, client assertions and the DPoP proofs of token requests.
 * @throws AssertionGrantStartupError when the storage has no conditional write and `allowPerInstanceReplay` is off; the
 *   storage's own error when it does not answer
 */
export async function prepareSingleUseStore(setup: SingleUseStoreSetup): Promise<StorageAdapter> {
  if (await writesConditionally(setup.persistent)) return setup.persistent;
  return recordPerInstance(
    { ...setup, option: 'auth.clientAssertions.allowPerInstanceReplay' },
    'used connect links, "authorize this app" links and client assertions',
  );
}

/** For a token storage without a conditional write: a record of this instance's own if allowed, else no start. */
function recordPerInstance(
  setup: Pick<AssertionReplayStoreSetup, 'allowPerInstanceReplay' | 'option' | 'logger' | 'createMemory'>,
  what: string,
): Promise<StorageAdapter> {
  const { allowPerInstanceReplay, option, logger } = setup;
  if (!allowPerInstanceReplay) {
    throw new AssertionGrantStartupError(
      `The token storage has no conditional write, so ${what} cannot be recorded once for every instance; use Redis, ` +
        `SQLite, Cloudflare D1 or Durable Objects token storage, or set ${option}: true`,
    );
  }
  logger.warn(
    `${option}: the token storage has no conditional write, so each instance records ${what} in its own memory`,
  );
  return setup.createMemory();
}

/** Whether one conditional write succeeds; false when the store has none, and the store's own error for a failure. */
async function writesConditionally(store: WagStore): Promise<boolean> {
  try {
    await claimWagKey(store, `assertion-probe:${randomUUID()}`, 1);
    return true;
  } catch (error) {
    if (error instanceof StorageNotSupportedError) return false;
    throw error;
  }
}

/** {@link writesConditionally}, where a store that fails stops the start. */
async function hasConditionalWrite(store: WagStore): Promise<boolean> {
  try {
    return await writesConditionally(store);
  } catch (error) {
    throw new AssertionGrantStartupError(
      `The token storage could not be probed for used assertions: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
