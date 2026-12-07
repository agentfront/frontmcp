import { CredentialProviderFailedError } from '@frontmcp/auth';

import { toMcpAnswer } from '../mcp-answer';

/** A credential factory's failure answers a fixed message with its error ID, in production and development (#1675). */
describe('CredentialProviderFailedError answered to a tool call', () => {
  it.each([true, false])('answers the fixed message and the error ID (isDevelopment: %s)', (isDevelopment) => {
    const failure = new CredentialProviderFailedError('crm', 'factory', {
      name: 'Error',
      code: 'E_UPSTREAM',
      status: 401,
    });
    const logger = { error: jest.fn(), warn: jest.fn() };

    const answer = toMcpAnswer(failure, { method: 'tools/call', stage: 'execute', isDevelopment, logger });

    expect(answer.outcome).toBe('result');
    if (answer.outcome !== 'result') return;
    expect(answer.result.content).toEqual([
      {
        type: 'text',
        text: `The credential of auth provider "crm" could not be loaded (error ID: ${failure.errorId})`,
      },
    ]);
    expect(answer.result._meta).toMatchObject({ code: 'CREDENTIAL_PROVIDER_FAILED', errorId: failure.errorId });
    expect(JSON.stringify(answer.result)).not.toContain('E_UPSTREAM');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
