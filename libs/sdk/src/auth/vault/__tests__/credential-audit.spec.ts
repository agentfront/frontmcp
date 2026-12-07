/**
 * `authProvidersVault.audit` (#1672): one `credential.audit` line at info level for each change to a caller's
 * credentials and each use of one, with hashed identifiers by default, and never a credential value.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { CREDENTIAL_AUDIT_MESSAGE, credentialAuditId, type CredentialAuditRecord } from '../credential-audit';
import { CREDENTIAL_CHANGES } from '../credential-changes';

const VAULT_SECRET = 'credential-audit-spec-secret';
const FACTORY_TOKEN = 'crm-placeholder-factory-token';
const REFRESHED_TOKEN = 'crm-placeholder-refreshed-token';
const SET_KEY = 'notes-placeholder-set-key';
const ROTATED_KEY = 'notes-placeholder-rotated-key';
const FAILING_KEY = 'broken-placeholder-failing-key';
const SECRETS = [FACTORY_TOKEN, REFRESHED_TOKEN, SET_KEY, ROTATED_KEY, FAILING_KEY];

@Tool({ name: 'use_all', inputSchema: {} })
class UseAllTool extends ToolContext {
  async execute() {
    await this.authProviders.get('crm');
    await this.authProviders.refresh('crm');
    await this.authProviders.get('broken').catch(() => undefined);
    await this.authProviders.set('notes', { type: 'api_key', key: SET_KEY, headerName: 'X-Api-Key' });
    await this.authProviders.rotate('notes', { type: 'api_key', key: ROTATED_KEY, headerName: 'X-Api-Key' });
    await this.authProviders.revoke('notes');
    return { done: true };
  }
}

@Tool({ name: 'use_work_mail', inputSchema: {} })
class UseWorkMailTool extends ToolContext {
  async execute() {
    await this.authProviders.set(
      'mail',
      { type: 'api_key', key: SET_KEY, headerName: 'X-Api-Key' },
      { connection: 'work' },
    );
    await this.authProviders.revoke('mail', { connection: 'work' });
    return { done: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [UseAllTool, UseWorkMailTool] })
class DeskApp {}

const records: LogRecord[] = [];

@LogTransport({ name: 'AuditCapture', description: 'Keeps every log record for assertions' })
class AuditCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    records.push(record);
  }
}

const providers: CredentialProviderConfig[] = [
  {
    name: 'crm',
    scope: 'user',
    loading: 'lazy',
    factory: async () => ({ type: 'bearer', token: FACTORY_TOKEN }),
    refresh: async () => ({ type: 'bearer', token: REFRESHED_TOKEN }),
  },
  {
    name: 'notes',
    scope: 'user',
    loading: 'lazy',
    factory: async () => null,
    onRevoke: async (credential) => {
      throw new Error(`revocation endpoint refused ${credential.type === 'api_key' ? credential.key : ''}`);
    },
  },
  { name: 'mail', scope: 'user', loading: 'lazy', connections: true, factory: async () => null },
  {
    name: 'broken',
    scope: 'user',
    loading: 'lazy',
    factory: async () => {
      throw new Error(`upstream refused api_key=${FAILING_KEY}`);
    },
  },
];

const ISSUER = 'https://idp.example.com';
const ALICE = { authContext: { sessionId: 'alice-session', user: { sub: 'alice', iss: ISSUER } } };

function serverWith(audit: unknown): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'credential-audit', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Debug, enableConsole: false, transports: [AuditCapture] },
    authProvidersVault: { providers, ...(audit !== undefined && { audit }) },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
}

const auditLines = () => records.filter((record) => record.message === CREDENTIAL_AUDIT_MESSAGE);
const auditRecords = () => auditLines().map((record) => JSON.parse(String(record.args[0])) as CredentialAuditRecord);

const savedVaultSecret = process.env['VAULT_SECRET'];

beforeAll(() => {
  process.env['VAULT_SECRET'] = VAULT_SECRET;
});

afterAll(() => {
  if (savedVaultSecret === undefined) delete process.env['VAULT_SECRET'];
  else process.env['VAULT_SECRET'] = savedVaultSecret;
});

beforeEach(() => {
  records.length = 0;
});

describe('authProvidersVault.audit: true', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await serverWith(true);
  });

  afterAll(async () => server.dispose());

  it('logs one line at info level per use and change, in order, with outcome and reason', async () => {
    await server.callTool('use_all', {}, ALICE);

    expect(auditLines().every((record) => record.level === LogLevel.Info)).toBe(true);
    expect(
      auditRecords().map(({ type, providers, outcome, reason }) => ({ type, providers, outcome, reason })),
    ).toEqual([
      { type: 'acquired', providers: ['crm'], outcome: 'success', reason: undefined },
      { type: 'refreshed', providers: ['crm'], outcome: 'success', reason: undefined },
      { type: 'factory-error', providers: ['broken'], outcome: 'failure', reason: 'factory' },
      { type: 'set', providers: ['notes'], outcome: 'success', reason: undefined },
      { type: 'rotated', providers: ['notes'], outcome: 'success', reason: undefined },
      { type: 'revoke-error', providers: ['notes'], outcome: 'failure', reason: 'revoke' },
      { type: 'revoked', providers: ['notes'], outcome: 'success', reason: undefined },
    ]);
  });

  it('logs the issuer, subject and session hashed, so a known id can be looked up with credentialAuditId()', async () => {
    await server.callTool('use_all', {}, ALICE);

    const [first] = auditRecords();
    expect(first).toEqual({
      type: expect.any(String),
      providers: ['crm'],
      outcome: 'success',
      issuer: credentialAuditId(ISSUER, VAULT_SECRET),
      subject: credentialAuditId('alice', VAULT_SECRET),
      sessionId: credentialAuditId('alice-session', VAULT_SECRET),
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    expect(first.subject).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(auditRecords())).not.toContain('alice');
  });

  it('logs the named connection of a change to it as it is (#1678)', async () => {
    await server.callTool('use_work_mail', {}, ALICE);

    expect(auditRecords().map(({ type, providers, connection }) => ({ type, providers, connection }))).toEqual([
      { type: 'set', providers: ['mail'], connection: 'work' },
      { type: 'revoked', providers: ['mail'], connection: 'work' },
    ]);
  });

  it('gives a factory error the error ID the error log shows', async () => {
    await server.callTool('use_all', {}, ALICE);

    const failure = auditRecords().find(({ type }) => type === 'factory-error');
    expect(failure?.errorId).toMatch(/^err_/);
    expect(records.some((record) => record.message.includes(`[${failure?.errorId}]`))).toBe(true);
  });

  it('never logs a credential value, at any level', async () => {
    await server.callTool('use_all', {}, ALICE);

    const logged = JSON.stringify(records.map(({ message, args }) => [message, args]));
    for (const secret of SECRETS) expect(logged).not.toContain(secret);
  });
});

describe("authProvidersVault.audit: { identifiers: 'clear' }", () => {
  it('logs the issuer, subject and session as they are', async () => {
    const server = await serverWith({ identifiers: 'clear' });
    try {
      await server.callTool('use_all', {}, ALICE);
    } finally {
      await server.dispose();
    }

    expect(auditRecords()[0]).toMatchObject({ issuer: ISSUER, subject: 'alice', sessionId: 'alice-session' });
  });
});

describe('authProvidersVault without audit', () => {
  it('logs no audit line', async () => {
    const server = await serverWith(undefined);
    try {
      await server.callTool('use_all', {}, ALICE);
    } finally {
      await server.dispose();
    }

    expect(auditLines()).toEqual([]);
  });
});

describe('a credential use listener that fails', () => {
  it('is logged, and the others and the use still run', async () => {
    const server = await serverWith(undefined);
    const uses: string[] = [];
    try {
      const changes = server.scope.providers.get(CREDENTIAL_CHANGES);
      changes.onUse(() => {
        throw new Error('listener down');
      });
      changes.onUse(async () => {
        throw new Error('async listener down');
      });
      changes.onUse((use) => void uses.push(use.type));
      expect((await server.callTool('use_all', {}, ALICE)).isError).toBeFalsy();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await server.dispose();
    }

    expect(uses).toEqual(['acquired', 'refreshed', 'factory-error', 'revoke-error']);
    const warnings = records.filter((record) => record.message.includes('A credential use listener failed'));
    expect(warnings).toHaveLength(8);
  });
});
