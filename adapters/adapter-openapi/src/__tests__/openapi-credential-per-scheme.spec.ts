/** What an `authProviderMapper` function returns is the credential of its own security scheme, and of no other. */

import { OpenAPIToolGenerator } from 'mcp-from-openapi';

import type { FrontMcpContext } from '@frontmcp/sdk';

import { resolveToolSecurity } from '../openapi.security';
import type { OpenApiAdapterOptions } from '../openapi.types';

const securitySchemes = {
  Login: { type: 'openIdConnect', openIdConnectUrl: 'https://login.example.com/.well-known/openid-configuration' },
  AppKey: { type: 'apiKey', in: 'header', name: 'X-App-Key' },
  UserKey: { type: 'apiKey', in: 'header', name: 'X-User-Key' },
  QueryKey: { type: 'apiKey', in: 'query', name: 'api_key' },
  CookieKey: { type: 'apiKey', in: 'cookie', name: 'api_key' },
  CookieHeader: { type: 'apiKey', in: 'header', name: 'Cookie' },
};

type CredentialOptions = Pick<OpenApiAdapterOptions, 'authProviderMapper' | 'staticAuth'>;

async function credentialsOf(security: Record<string, string[]>[], options: CredentialOptions) {
  const generator = await OpenAPIToolGenerator.fromJSON({
    openapi: '3.0.3',
    info: { title: 'Desk API', version: '1.0.0' },
    servers: [{ url: 'https://api.example.com' }],
    components: { securitySchemes },
    paths: { '/tickets': { get: { operationId: 'listTickets', security, responses: { 200: { description: 'ok' } } } } },
  });
  const [tool] = await generator.generateTools();
  return resolveToolSecurity(tool, {} as FrontMcpContext, options);
}

describe('authProviderMapper: a credential per security scheme', () => {
  const appKey = () => 'app-1';
  const userKey = () => 'user-1';
  const none = () => undefined;

  it('sends the token of an OpenID Connect scheme as a bearer token', async () => {
    const { headers } = await credentialsOf([{ Login: [] }], { authProviderMapper: { Login: () => 'token-1' } });

    expect(headers).toEqual({ Authorization: 'Bearer token-1' });
  });

  it.each([
    [
      'a class instance',
      new (class Vault {
        Login() {
          return 'token-1';
        }
      })(),
    ],
    ['a Proxy', new Proxy({}, { get: () => () => 'token-1' })],
  ])('calls the functions of %s', async (_kind, functions) => {
    const authProviderMapper = functions as CredentialOptions['authProviderMapper'];
    const { headers } = await credentialsOf([{ Login: [] }], { authProviderMapper });

    expect(headers).toEqual({ Authorization: 'Bearer token-1' });
  });

  it('sends each key of an operation that needs two', async () => {
    const authProviderMapper = { AppKey: appKey, UserKey: userKey };
    const { headers } = await credentialsOf([{ AppKey: [], UserKey: [] }], { authProviderMapper });

    expect(headers).toEqual({ 'X-App-Key': 'app-1', 'X-User-Key': 'user-1' });
  });

  it('names only the scheme without a credential where another one has it', async () => {
    const security: Record<string, string[]>[] = [{ AppKey: [], UserKey: [] }, { Login: [] }];
    const authProviderMapper = { AppKey: appKey, UserKey: none, Login: none };

    await expect(credentialsOf(security, { authProviderMapper })).rejects.toThrow(
      /Required security schemes: UserKey \(apiKey\)\n/,
    );
  });

  it('sends two keys of one name, each in its place', async () => {
    const authProviderMapper = { QueryKey: () => 'query-1', CookieKey: () => 'cookie-1' };
    const sent = await credentialsOf([{ QueryKey: [], CookieKey: [] }], { authProviderMapper });

    expect(sent).toMatchObject({ query: { api_key: 'query-1' }, cookies: { api_key: 'cookie-1' } });
  });

  it('sends a cookie of staticAuth that no scheme names beside a Cookie header', async () => {
    const authProviderMapper = { CookieHeader: () => 'login=user-1' };
    const staticAuth = { cookies: { region: 'eu' } };
    const sent = await credentialsOf([{ CookieHeader: [] }], { authProviderMapper, staticAuth });

    expect(sent).toMatchObject({ headers: { Cookie: 'login=user-1' }, cookies: { region: 'eu' } });
  });

  it.each([
    ['the first', { AppKey: appKey, UserKey: userKey }, { 'X-App-Key': 'app-1' }],
    ['the one there is', { AppKey: none, UserKey: userKey }, { 'X-User-Key': 'user-1' }],
  ])('sends %s of two keys where the operation takes either', async (_which, authProviderMapper, expected) => {
    const { headers } = await credentialsOf([{ AppKey: [] }, { UserKey: [] }], { authProviderMapper });

    expect(headers).toEqual(expected);
  });
});
