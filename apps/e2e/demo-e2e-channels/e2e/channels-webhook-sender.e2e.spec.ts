/**
 * E2E: a webhook channel with `source.auth` delivers only requests its sender signed. An unsigned request, one
 * signed with another secret, and a signed request sent again are answered 401 and reach no session. A signed body
 * whose raw bytes the server does not keep (text/plain) is answered 415 and reaches no session. A channel with a
 * bearer secret delivers a request that sends it, with the scheme in any case, and refuses one that does not.
 */
import { createHmac } from 'node:crypto';

import { expect, test } from '@frontmcp/testing';

import { BEARER_DEPLOY_HOOK_SECRET } from '../src/apps/channels/channels/bearer-deploy.channel';
import { SIGNED_DEPLOY_HOOK_SECRET } from '../src/apps/channels/channels/signed-deploy.channel';

interface ToolCaller {
  tools: { call(name: string, args: object): Promise<{ json<T>(): T }> };
}

function signedHeaders(secret: string, body: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return { 'x-frontmcp-timestamp': timestamp, 'x-frontmcp-signature': `v1=${signature}` };
}

function postDeploy(baseUrl: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/hooks/signed-deploy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

async function notificationsOf(mcp: ToolCaller, sessionId: string): Promise<string[]> {
  const result = await mcp.tools.call('get-session-notifications', { sessionId });
  return result.json<{ notifications: Array<{ content: string }> }>().notifications.map((entry) => entry.content);
}

test.describe('Webhook channel sender check over HTTP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  test('refuses an unsigned request, and no session receives it', async ({ server, mcp }) => {
    await mcp.tools.call('register-test-session', { sessionId: 'hook-unsigned' });

    const response = await postDeploy(server.info.baseUrl, JSON.stringify({ status: 'failed', version: 'x' }));

    expect(response.status).toBe(401);
    expect(await notificationsOf(mcp, 'hook-unsigned')).toEqual([]);
    await mcp.tools.call('unregister-test-session', { sessionId: 'hook-unsigned' });
  });

  test('refuses a request signed with another secret', async ({ server, mcp }) => {
    await mcp.tools.call('register-test-session', { sessionId: 'hook-wrong-secret' });
    const body = JSON.stringify({ status: 'failed', version: 'x' });

    const response = await postDeploy(
      server.info.baseUrl,
      body,
      signedHeaders('another-secret-that-is-long-enough-0123456789', body),
    );

    expect(response.status).toBe(401);
    expect(await notificationsOf(mcp, 'hook-wrong-secret')).toEqual([]);
    await mcp.tools.call('unregister-test-session', { sessionId: 'hook-wrong-secret' });
  });

  test('delivers a signed request once, and refuses it sent again', async ({ server, mcp }) => {
    await mcp.tools.call('register-test-session', { sessionId: 'hook-signed' });
    const body = JSON.stringify({ status: 'succeeded', version: '2.4.0' });
    const headers = signedHeaders(SIGNED_DEPLOY_HOOK_SECRET, body);

    const first = await postDeploy(server.info.baseUrl, body, headers);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, channel: 'signed-deploys' });

    const replayed = await postDeploy(server.info.baseUrl, body, headers);
    expect(replayed.status).toBe(401);

    expect(await notificationsOf(mcp, 'hook-signed')).toEqual(['Signed deploy succeeded: 2.4.0']);
    await mcp.tools.call('unregister-test-session', { sessionId: 'hook-signed' });
  });

  test('answers 415 to a signed text/plain request, and no session receives it', async ({ server, mcp }) => {
    await mcp.tools.call('register-test-session', { sessionId: 'hook-text' });
    const body = 'status=failed version=x';

    const response = await postDeploy(server.info.baseUrl, body, {
      'content-type': 'text/plain',
      ...signedHeaders(SIGNED_DEPLOY_HOOK_SECRET, body),
    });

    expect(response.status).toBe(415);
    expect(await notificationsOf(mcp, 'hook-text')).toEqual([]);
    await mcp.tools.call('unregister-test-session', { sessionId: 'hook-text' });
  });

  test('delivers a request with the bearer secret, and refuses one without it', async ({ server, mcp }) => {
    await mcp.tools.call('register-test-session', { sessionId: 'hook-bearer' });
    const post = (authorization?: string) =>
      fetch(`${server.info.baseUrl}/hooks/bearer-deploy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authorization !== undefined && { authorization }) },
        body: JSON.stringify({ status: 'succeeded', version: '3.1.0' }),
      });

    expect((await post()).status).toBe(401);
    expect((await post('Bearer another-secret')).status).toBe(401);
    expect((await post(BEARER_DEPLOY_HOOK_SECRET)).status).toBe(401);
    expect((await post(`bearer \t${BEARER_DEPLOY_HOOK_SECRET}`)).status).toBe(200);

    expect(await notificationsOf(mcp, 'hook-bearer')).toEqual(['Bearer deploy succeeded: 3.1.0']);
    await mcp.tools.call('unregister-test-session', { sessionId: 'hook-bearer' });
  });
});
