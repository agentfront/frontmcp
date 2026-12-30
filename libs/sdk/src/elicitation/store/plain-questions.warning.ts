import { isProduction } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';
import { isElicitationEncryptionAvailable } from './elicitation-encryption';

let isNoted = false;

/** Say once per process, in production, which secret to set where questions and answers are stored unencrypted. */
export function notePlainQuestions(storeType: string, logger?: FrontMcpLogger): void {
  if (isNoted || !logger || !isProduction() || isElicitationEncryptionAvailable()) return;
  isNoted = true;
  logger.warn(
    `elicitation: the ${storeType} store keeps questions and answers unencrypted. Set the secret ` +
      'MCP_ELICITATION_SECRET, such as with openssl rand -hex 32, the same on every instance. 2.0 does not start ' +
      'without a secret.',
  );
}
