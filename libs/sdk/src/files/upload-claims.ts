import { sha256Hex } from '@frontmcp/utils';

import { type FrontMcpLogger, type ScopeEntry } from '../common';
import { describeThrown } from '../duty/describe-thrown';
import { FileRefusedError } from '../errors/files.errors';
import { serverClaimsOf } from '../storage/server-claim-storage';
import { CLAIM_CLOCK_SKEW_SECONDS, type SharedClaims } from '../storage/shared-claims';

/** What an upload is marked with once: its `requestState` was used, or its call was counted. */
export type UploadMark = 'consumed' | 'counted';

/** The marks of a server's uploads, so each one is set once by all of its instances that share a store. */
export class UploadClaims {
  constructor(
    private readonly logger: Pick<FrontMcpLogger, 'error'>,
    private readonly claims: SharedClaims,
  ) {}

  /**
   * Whether this call set `mark` on what `value` names, whose `requestState` expires at `expiresAt` (epoch ms).
   * @throws FileRefusedError when the store does not say
   */
  async take(mark: UploadMark, value: string, expiresAt: number): Promise<boolean> {
    const ttlSeconds = Math.ceil((expiresAt - Date.now()) / 1000) + CLAIM_CLOCK_SKEW_SECONDS;
    try {
      return await this.claims.take(`${mark}:${sha256Hex(value)}`, ttlSeconds);
    } catch (error) {
      this.logger.error(`The store did not say whether an upload was used: ${describeThrown(error)}`);
      throw new FileRefusedError(
        "The server cannot check now whether this upload was used, so the tool didn't run. Send the call again later.",
        'UPLOAD_NOT_CHECKED',
      );
    }
  }
}

/** The marks of a scope's uploads in the store its signed requests are remembered in, chosen when the server starts. */
export function uploadClaimsOf(scope: ScopeEntry): UploadClaims {
  return new UploadClaims(scope.logger, serverClaimsOf(scope, 'upload', 'File uploads'));
}
