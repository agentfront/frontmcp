import type { FrontMcpLogger } from '../../../common';

const SECRETS = ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'];

describe('notePlainQuestions', () => {
  const environment = { ...process.env };
  const logger = { warn: jest.fn() } as unknown as FrontMcpLogger;

  beforeEach(() => {
    jest.resetModules();
    jest.mocked(logger.warn).mockClear();
    for (const name of SECRETS) delete process.env[name];
    process.env['NODE_ENV'] = 'production';
  });

  afterEach(() => {
    process.env = { ...environment };
  });

  it('names the secret to set once, for all stores of a process', async () => {
    const { notePlainQuestions } = await import('../plain-questions.warning');

    notePlainQuestions('redis', logger);
    notePlainQuestions('sqlite', logger);

    expect(jest.mocked(logger.warn).mock.calls).toEqual([[expect.stringMatching(/redis .* MCP_ELICITATION_SECRET/)]]);
  });

  it.each([
    ['with a secret', { MCP_SERVER_SECRET: 'a-secret' }],
    ['in development', { NODE_ENV: 'development' }],
  ])('says nothing %s', async (_case, env) => {
    Object.assign(process.env, env);
    const { notePlainQuestions } = await import('../plain-questions.warning');

    notePlainQuestions('redis', logger);

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
