import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { PreferencesApp } from './app';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  const secretBefore = process.env['REMEMBER_SECRET'];
  let server: DirectMcpServer;

  beforeEach(async () => {
    process.env['REMEMBER_SECRET'] = crypto.randomUUID();
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'remember-example', version: '1.0.0' },
      apps: [PreferencesApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
    if (secretBefore === undefined) delete process.env['REMEMBER_SECRET'];
    else process.env['REMEMBER_SECRET'] = secretBefore;
  });

  it('reads on a later call what an earlier one stored', async () => {
    await server.callTool('set_language', { language: 'fr' }, caller('alice'));

    const { structuredContent } = await server.callTool('get_language', {}, caller('alice'));
    expect(structuredContent).toEqual({ language: 'fr' });
  });

  it('gives no caller the value of another', async () => {
    await server.callTool('set_language', { language: 'fr' }, caller('alice'));

    const { structuredContent } = await server.callTool('get_language', {}, caller('bob'));
    expect(structuredContent).toEqual({ language: 'en' });
  });
});
