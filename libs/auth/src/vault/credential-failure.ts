import { escapeControlCharacters } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import {
  CredentialProviderFailedError,
  CredentialStoreUnavailableError,
  type CredentialFailureStage,
  type CredentialFailureSummary,
  type CredentialStoreOperation,
} from '../errors/auth-internal.errors';
import type { Credential } from '../session';
import { redactCredentialText } from './credential-secrets';

const LOGGABLE_IDENTIFIER = /^[\w.:-]{1,64}$/;

function loggableIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && LOGGABLE_IDENTIFIER.test(value) ? value : undefined;
}

/** The name, code and HTTP status of an error: what is logged of it above debug level, never its message. */
export function credentialFailureSummaryOf(error: unknown): CredentialFailureSummary {
  if (!(error instanceof Error)) return { name: typeof error };
  const { code, status, statusCode, response } = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  const httpStatus = [status, statusCode, response?.status].find((value) => Number.isInteger(value)) as
    | number
    | undefined;
  const loggableCode = typeof code === 'number' && Number.isFinite(code) ? code : loggableIdentifier(code);
  return {
    name: loggableIdentifier(error.name) ?? 'Error',
    ...(loggableCode !== undefined && { code: loggableCode }),
    ...(httpStatus !== undefined && { status: httpStatus }),
  };
}

/**
 * Log an error that may carry a credential in its message: `what` with its name, code and status at warn level, and
 * its message, credential values redacted (those of `credentials` and any that look like one), only at debug level.
 */
export function logCredentialError(
  logger: AuthLogger | undefined,
  what: string,
  error: unknown,
  credentials: readonly Credential[] = [],
): void {
  if (!logger) return;
  logger.warn(what, credentialFailureSummaryOf(error));
  const message = error instanceof Error ? error.message : String(error);
  logger.debug(`${what}: ${escapeControlCharacters(redactCredentialText(message, credentials))}`);
}

/**
 * The error to throw in place of one a credential factory, refresh or source threw, logged once with its error ID
 * (see {@link logCredentialError}). One already replaced is returned as it is.
 */
export function credentialFailureOf(
  error: unknown,
  provider: string,
  stage: CredentialFailureStage,
  logger: AuthLogger | undefined,
  credentials: readonly Credential[] = [],
): CredentialProviderFailedError {
  if (error instanceof CredentialProviderFailedError) return error;
  const failure = new CredentialProviderFailedError(provider, stage, credentialFailureSummaryOf(error));
  logCredentialError(logger, `${failure.message} [${failure.errorId}]`, error, credentials);
  return failure;
}

/**
 * The error to throw in place of one the credential store threw (`onStoreError: 'fail'`), logged once with its error ID
 * (see {@link logCredentialError}). One already replaced is returned as it is.
 */
export function credentialStoreFailureOf(
  error: unknown,
  provider: string,
  store: string,
  operation: CredentialStoreOperation,
  logger: AuthLogger | undefined,
): CredentialStoreUnavailableError {
  if (error instanceof CredentialStoreUnavailableError) return error;
  const failure = new CredentialStoreUnavailableError(provider, store, operation, credentialFailureSummaryOf(error));
  logCredentialError(logger, `${failure.message} [${failure.errorId}]`, error);
  return failure;
}
