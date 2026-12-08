import {
  DuplicatePluginEntryError,
  DuplicatePluginError,
  JwtSecretRequiredError,
  PluginConfiguredTwiceError,
  SessionSecretRequiredError,
  ToolAliasConflictError,
  VaultSecretRequiredError,
} from '../index';
import {
  describeConfigIssues,
  findMisconfiguration,
  findStartupMisconfiguration,
  MISCONFIGURATION_REMEDIES,
  misconfigurationBody,
} from '../misconfiguration';

describe('misconfiguration classification (#646)', () => {
  it('recognizes a missing session secret and names the setting', () => {
    const found = findMisconfiguration(new SessionSecretRequiredError('session-id encryption'));
    expect(found?.code).toBe('SESSION_SECRET_REQUIRED');
    expect(misconfigurationBody(found!)).toEqual({
      error: 'server_misconfigured',
      code: 'SESSION_SECRET_REQUIRED',
      message: expect.stringContaining('MCP_SESSION_SECRET'),
    });
  });

  it('recognizes a missing JWT secret', () => {
    expect(findMisconfiguration(new JwtSecretRequiredError('orchestrated'))?.code).toBe('JWT_SECRET_REQUIRED');
  });

  it('recognizes a missing vault secret and names the settings that give it (BC2-025)', () => {
    const found = findStartupMisconfiguration(new VaultSecretRequiredError('auth.tokenStorage'));
    expect(found?.code).toBe('VAULT_SECRET_REQUIRED');
    expect(found?.remedy).toMatch(/Set VAULT_SECRET .*authProvidersVault\.keys.*the value of JWT_SECRET/s);
  });

  it('finds a fault wrapped in a cause chain', () => {
    const wrapped = new Error('boom', { cause: new SessionSecretRequiredError('x') });
    expect(findMisconfiguration(wrapped)?.code).toBe('SESSION_SECRET_REQUIRED');
  });

  it('recognizes a tool alias conflict without echoing the aliases', () => {
    const found = findMisconfiguration(
      new ToolAliasConflictError(['alias "secret_tool" of tool "a" is the name of tool "b"']),
    );
    expect(found?.code).toBe('TOOL_ALIAS_CONFLICT');
    expect(found?.remedy).not.toContain('secret_tool');
  });

  it('recognizes a plugin installed twice in a server that allows one', () => {
    const found = findMisconfiguration(new DuplicatePluginError('catalog', 'One catalog holds every source.'));
    expect(found?.code).toBe('DUPLICATE_PLUGIN');
    expect(found?.remedy).toContain('Install it once');
  });

  it('recognizes a plugin listed twice in one plugins list', () => {
    const found = findMisconfiguration(new DuplicatePluginEntryError('ledger', '@FrontMcp({ plugins })', 1, 2));
    expect(found?.code).toBe('DUPLICATE_PLUGIN_ENTRY');
    expect(found?.remedy).toContain('List it once with all its options');
  });

  it('recognizes a plugin a server option installs and the plugins list names too', () => {
    const found = findMisconfiguration(new PluginConfiguredTwiceError('ObservabilityPlugin', 'observability'));
    expect(found?.code).toBe('PLUGIN_CONFIGURED_TWICE');
    expect(found?.remedy).toContain('Configure the plugin in one place');
  });

  it('maps a ZodError that failed the server start to CONFIG_INVALID, wrapped or not', () => {
    const err = new Error('bad config');
    err.name = 'ZodError';

    expect(findStartupMisconfiguration(err)?.code).toBe('CONFIG_INVALID');
    expect(findStartupMisconfiguration(new Error('build failed', { cause: err }))?.code).toBe('CONFIG_INVALID');
  });

  it('does not take the ZodError of a request for a misconfiguration', () => {
    const err = new Error('bad request body');
    err.name = 'ZodError';

    expect(findMisconfiguration(err)).toBeUndefined();
    expect(findMisconfiguration(new Error('flow failed', { cause: err }))).toBeUndefined();
  });

  it('recognizes a coded error that failed the server start, and no other failure', () => {
    const wrapped = new Error('build failed', { cause: new JwtSecretRequiredError('local') });

    expect(findStartupMisconfiguration(wrapped)?.code).toBe('JWT_SECRET_REQUIRED');
    expect(findStartupMisconfiguration(new Error('connect ECONNREFUSED'))).toBeUndefined();
    expect(findStartupMisconfiguration('not an error')).toBeUndefined();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'does not treat the inherited key %s as a misconfiguration code',
    (code) => {
      const err = Object.assign(new Error('boom'), { code });
      expect(findMisconfiguration(err)).toBeUndefined();
    },
  );

  it('ignores ordinary errors and never echoes the message', () => {
    expect(findMisconfiguration(new Error('secret=abc'))).toBeUndefined();
    expect(findMisconfiguration('nope')).toBeUndefined();
    expect(Object.keys(MISCONFIGURATION_REMEDIES)).toContain('SESSION_SECRET_REQUIRED');
  });
});

describe('describeConfigIssues (#769)', () => {
  it('names each invalid field of a ZodError in the cause chain', () => {
    const zodError = Object.assign(new Error('[...]'), {
      name: 'ZodError',
      issues: [
        { path: ['apps'], message: 'Invalid input: expected array, received undefined' },
        { path: ['info', 'name'], message: 'Invalid input: expected string, received number' },
        { path: [], message: 'Unrecognized key' },
      ],
    });
    expect(describeConfigIssues(new Error('build failed', { cause: zodError }))).toBe(
      'apps: Invalid input: expected array, received undefined; ' +
        'info.name: Invalid input: expected string, received number; (root): Unrecognized key',
    );
  });

  it('reports a failed union through its closest branch', () => {
    const zodError = Object.assign(new Error('[...]'), {
      name: 'ZodError',
      issues: [
        {
          code: 'invalid_union',
          path: [],
          message: 'Invalid input',
          errors: [
            [{ path: ['apps'], message: 'Invalid input: expected array, received undefined' }],
            [
              { path: ['apps'], message: 'Invalid input: expected array, received undefined' },
              { path: ['splitByApp'], message: 'Invalid input: expected true' },
            ],
          ],
        },
      ],
    });
    expect(describeConfigIssues(zodError)).toBe('apps: Invalid input: expected array, received undefined');
  });

  it('returns undefined for any other failure', () => {
    expect(describeConfigIssues(new Error('connect ECONNREFUSED'))).toBeUndefined();
    expect(describeConfigIssues('not an error')).toBeUndefined();
  });
});
