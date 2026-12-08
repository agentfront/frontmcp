/**
 * E2E: the generated security harness stops its test identity provider when the server under test fails to start,
 * so `frontmcp test` is not held open by a listening port.
 */
import { MockOAuthServer } from '@frontmcp/testing';

import { startSecuritySuite } from './security/harness';

describe('Generated security harness', () => {
  const savedEntry = process.env['SECURITY_SERVER_ENTRY'];

  afterEach(() => {
    process.env['SECURITY_SERVER_ENTRY'] = savedEntry;
    jest.restoreAllMocks();
  });

  it('stops the identity provider when the server fails to start', async () => {
    const started: string[] = [];
    const realStart = MockOAuthServer.prototype.start;
    jest.spyOn(MockOAuthServer.prototype, 'start').mockImplementation(async function (this: MockOAuthServer) {
      const info = await realStart.call(this);
      started.push(info.baseUrl);
      return info;
    });
    process.env['SECURITY_SERVER_ENTRY'] = 'apps/e2e/demo-e2e-security-suite/e2e/mutants/startup-failure.server.ts';

    await expect(startSecuritySuite()).rejects.toThrow();

    expect(started).toHaveLength(2);
    await expect(fetch(`${started[1]}/.well-known/openid-configuration`)).rejects.toThrow();
  }, 120_000);
});
