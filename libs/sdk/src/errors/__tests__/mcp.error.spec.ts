// errors/__tests__/mcp.error.spec.ts
import { AuthorityDeniedError } from '@frontmcp/auth';
import { ConcurrencyLimitError, ExecutionTimeoutError, GuardStorageUnavailableError } from '@frontmcp/guard';

import {
  AuthorityDeniedMcpError,
  EntryUnavailableError,
  formatMcpErrorResponse,
  GlobalConfigNotFoundError,
  GuardLimitMcpError,
  InvalidInputError,
  InvalidOutputError,
  isClientFacingError,
  isPublicError,
  MAX_REPORTED_VALIDATION_ISSUES,
  MAX_VALIDATION_DETAILS_CHARS,
  PublicMcpError,
  refused,
  toMcpError,
  ToolExecutionError,
  ToolNotFoundError,
} from '../mcp.error';

describe('MCP Error Handling', () => {
  describe('Public Errors', () => {
    it('should create ToolNotFoundError with correct properties', () => {
      const error = new ToolNotFoundError('my_tool');

      expect(error.isPublic).toBe(true);
      expect(error.code).toBe('TOOL_NOT_FOUND');
      expect(error.statusCode).toBe(404);
      expect(error.message).toBe('Tool "my_tool" not found');
      expect(error.errorId).toMatch(/^err_[a-f0-9]{16}$/);
    });

    it('should create InvalidInputError with validation details', () => {
      const validationErrors = [{ path: ['name'], message: 'Required' }];
      const error = new InvalidInputError('Validation failed', validationErrors);

      expect(error.isPublic).toBe(true);
      expect(error.code).toBe('INVALID_INPUT');
      expect(error.validationErrors).toEqual(validationErrors);
    });

    it('keeps the first 20 validation issues and says how many it left out', () => {
      const issues = Array.from({ length: 25 }, (_, index) => ({ path: ['tags', index], message: 'Expected string' }));
      const error = new InvalidInputError('Invalid tool input', issues);

      expect(MAX_REPORTED_VALIDATION_ISSUES).toBe(20);
      expect(error.validationErrors).toEqual(issues.slice(0, 20));
      expect(error.omittedValidationErrors).toBe(5);
      expect(error.getPublicMessage()).toContain('(5 more issues not shown)');
      expect(error.getPublicMessage()).not.toContain('"tags",\n    20');
    });

    it('counts the nested issues of a union against the same limit', () => {
      const branch = Array.from({ length: 30 }, (_, index) => ({ path: [index], message: 'Expected string' }));
      const error = new InvalidInputError('Invalid tool input', [
        { code: 'invalid_union', path: ['tags'], message: 'Invalid input', errors: [branch, branch] },
      ]);

      const [union] = error.validationErrors as Array<{ errors: unknown[][] }>;
      expect(union.errors.map((kept) => kept.length)).toEqual([19, 0]);
      expect(error.omittedValidationErrors).toBe(41);
    });

    it('counts the nested issues of a union that comes after the limit', () => {
      const ordinary = Array.from({ length: 20 }, (_, index) => ({
        path: ['tags', index],
        message: 'Expected string',
      }));
      const branch = Array.from({ length: 30 }, (_, index) => ({ path: [index], message: 'Expected string' }));
      const error = new InvalidInputError('Invalid tool input', [
        ...ordinary,
        { code: 'invalid_union', path: ['labels'], message: 'Invalid input', errors: [branch, branch] },
      ]);

      expect(error.validationErrors).toEqual(ordinary);
      expect(error.omittedValidationErrors).toBe(61);
      expect(error.getPublicMessage()).toContain('(61 more issues not shown)');
    });

    it('counts a list of nested issues that two unions share once', () => {
      const ordinary = Array.from({ length: 20 }, (_, index) => ({
        path: ['tags', index],
        message: 'Expected string',
      }));
      const errors = [
        [{ path: ['street'], message: 'Expected string' }],
        [{ path: ['city'], message: 'Expected string' }],
      ];
      const error = new InvalidInputError('Invalid tool input', [
        ...ordinary,
        { code: 'invalid_union', path: ['home'], message: 'Invalid input', errors },
        { code: 'invalid_union', path: ['work'], message: 'Invalid input', errors },
      ]);

      expect(error.omittedValidationErrors).toBe(4);
      expect(error.getPublicMessage()).toContain('(4 more issues not shown)');
    });

    it('counts none of a shared list that its details already show', () => {
      const branch = Array.from({ length: 12 }, (_, index) => ({ path: [index], message: 'Expected string' }));
      const errors = [branch];
      const error = new InvalidInputError('Invalid tool input', [
        { code: 'invalid_union', path: ['home'], message: 'Invalid input', errors },
        { code: 'invalid_union', path: ['work'], message: 'Invalid input', errors },
        { code: 'invalid_union', path: ['other'], message: 'Invalid input', errors },
      ]);

      const kept = error.validationErrors as Array<{ errors: unknown[][] }>;
      expect(kept.map((union) => union.errors[0].length)).toEqual([12, 6]);
      expect(error.omittedValidationErrors).toBe(1);
    });

    it('bounds the length of the validation details in its message', () => {
      const error = new InvalidInputError('Invalid tool input', [{ path: ['note'], message: 'x'.repeat(100_000) }]);

      expect(error.getPublicMessage().length).toBeLessThan(MAX_VALIDATION_DETAILS_CHARS + 100);
    });

    it('should expose public error message in both modes', () => {
      const error = new ToolNotFoundError('my_tool');

      const devResponse = error.toMcpError(true);
      const prodResponse = error.toMcpError(false);

      expect(devResponse.content[0].text).toBe('Tool "my_tool" not found');
      expect(prodResponse.content[0].text).toBe('Tool "my_tool" not found');
    });
  });

  describe('Configuration Errors', () => {
    it('should create GlobalConfigNotFoundError with correct properties', () => {
      const error = new GlobalConfigNotFoundError('CachePlugin', 'redis');

      expect(error.isPublic).toBe(true);
      expect(error.code).toBe('GLOBAL_CONFIG_NOT_FOUND');
      expect(error.statusCode).toBe(500);
      expect(error.pluginName).toBe('CachePlugin');
      expect(error.configKey).toBe('redis');
      expect(error.message).toBe(
        'Plugin "CachePlugin" requires global "redis" configuration. Add "redis" to your @FrontMcp decorator options.',
      );
    });

    it('should create GlobalConfigNotFoundError with unique error ID', () => {
      const error = new GlobalConfigNotFoundError('MyPlugin', 'someConfig');

      expect(error.errorId).toMatch(/^err_[a-f0-9]{16}$/);
    });
  });

  describe('Internal Errors', () => {
    it('should create InvalidOutputError with correct properties', () => {
      const error = new InvalidOutputError();

      expect(error.isPublic).toBe(false);
      expect(error.code).toBe('INVALID_OUTPUT');
      expect(error.statusCode).toBe(500);
      expect(error.errorId).toMatch(/^err_[a-f0-9]{16}$/);
    });

    it('should create ToolExecutionError with original error', () => {
      const originalError = new Error('DB connection failed');
      const error = new ToolExecutionError('my_tool', originalError);

      expect(error.isPublic).toBe(false);
      expect(error.code).toBe('TOOL_EXECUTION_ERROR');
      expect(error.originalError).toBe(originalError);
    });

    it('should hide internal details in production', () => {
      const error = new ToolExecutionError('my_tool', new Error('DB password is wrong'));

      const prodResponse = error.toMcpError(false);

      expect(prodResponse.content[0].text).toMatch(/Internal FrontMCP error/);
      expect(prodResponse.content[0].text).toMatch(/err_[a-f0-9]{16}/);
      expect(prodResponse.content[0].text).not.toMatch(/DB password/);
    });

    it('should expose internal details in development', () => {
      const error = new ToolExecutionError('my_tool', new Error('DB connection failed'));

      const devResponse = error.toMcpError(true);

      expect(devResponse.content[0].text).toMatch(/DB connection failed/);
    });
  });

  describe('Error Formatting', () => {
    it('should include error metadata', () => {
      const error = new ToolNotFoundError('my_tool');
      const response = error.toMcpError(false);

      expect(response.isError).toBe(true);
      expect(response._meta).toBeDefined();
      expect(response._meta?.errorId).toBe(error.errorId);
      expect(response._meta?.code).toBe('TOOL_NOT_FOUND');
      expect(response._meta?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('should include stack trace in development', () => {
      const error = new ToolNotFoundError('my_tool');
      const response = error.toMcpError(true);

      expect(response._meta?.stack).toBeDefined();
      expect(response._meta?.stack).toContain('ToolNotFoundError');
    });

    it('should exclude stack trace in production', () => {
      const error = new ToolNotFoundError('my_tool');
      const response = error.toMcpError(false);

      expect(response._meta?.stack).toBeUndefined();
    });

    it('should format validation errors properly', () => {
      const validationErrors = [
        { path: ['name'], message: 'Required' },
        { path: ['age'], message: 'Must be positive' },
      ];
      const error = new InvalidInputError('Validation failed', validationErrors);
      const response = error.toMcpError(false);

      expect(response.content[0].text).toContain('Validation failed');
      expect(response.content[0].text).toContain('name');
      expect(response.content[0].text).toContain('Required');
    });
  });

  describe('Error Utilities', () => {
    it('should identify public errors', () => {
      const publicError = new ToolNotFoundError('my_tool');
      const internalError = new InvalidOutputError();

      expect(isPublicError(publicError)).toBe(true);
      expect(isPublicError(internalError)).toBe(false);
    });

    it('should convert generic errors to MCP errors', () => {
      const genericError = new Error('Something went wrong');
      const response = formatMcpErrorResponse(genericError, false);

      expect(response.isError).toBe(true);
      expect(response.content[0].text).toMatch(/Internal FrontMCP error/);
      expect(response._meta?.code).toBe('SERVER_ERROR');
    });

    it('should preserve MCP errors when formatting', () => {
      const mcpError = new ToolNotFoundError('my_tool');
      const response = formatMcpErrorResponse(mcpError, false);

      expect(response.content[0].text).toBe('Tool "my_tool" not found');
      expect(response._meta?.code).toBe('TOOL_NOT_FOUND');
      expect(response._meta?.errorId).toBe(mcpError.errorId);
    });
  });

  describe('Error ID Generation', () => {
    it('should generate unique error IDs', () => {
      const error1 = new ToolNotFoundError('tool1');
      const error2 = new ToolNotFoundError('tool2');

      expect(error1.errorId).not.toBe(error2.errorId);
    });

    it('should allow custom error IDs', () => {
      const customId = 'err_custom123';
      const error = new InvalidOutputError(customId);

      expect(error.errorId).toBe(customId);
    });

    it('should format error IDs correctly', () => {
      const error = new ToolNotFoundError('my_tool');

      expect(error.errorId).toMatch(/^err_[a-f0-9]{16}$/);
    });

    it('maps a plain error to one MCP error, so every reader of it reports the same error ID', () => {
      const plain = new Error('vault password rejected');

      const mapped = toMcpError(plain);

      expect(toMcpError(plain)).toBe(mapped);
      expect(formatMcpErrorResponse(plain, false)._meta?.errorId).toBe(mapped.errorId);
      expect(toMcpError(new Error('vault password rejected')).errorId).not.toBe(mapped.errorId);
    });
  });

  describe('Error Inheritance', () => {
    it('should maintain instanceof checks', () => {
      const toolError = new ToolNotFoundError('my_tool');
      const inputError = new InvalidInputError('Bad input');
      const outputError = new InvalidOutputError();

      expect(toolError).toBeInstanceOf(Error);
      expect(toolError).toBeInstanceOf(ToolNotFoundError);
      expect(inputError).toBeInstanceOf(InvalidInputError);
      expect(outputError).toBeInstanceOf(InvalidOutputError);
    });

    it('should have correct error names', () => {
      const toolError = new ToolNotFoundError('my_tool');
      const inputError = new InvalidInputError('Bad input');

      expect(toolError.name).toBe('ToolNotFoundError');
      expect(inputError.name).toBe('InvalidInputError');
    });
  });

  describe('Environment-based Behavior', () => {
    const originalEnv = process.env['NODE_ENV'];

    afterEach(() => {
      process.env['NODE_ENV'] = originalEnv;
    });

    it('should use production mode when NODE_ENV is production', () => {
      process.env['NODE_ENV'] = 'production';
      const error = new InvalidOutputError();
      const response = formatMcpErrorResponse(error);

      expect(response._meta?.stack).toBeUndefined();
    });

    it('should use development mode when NODE_ENV is not production', () => {
      process.env['NODE_ENV'] = 'development';
      const error = new InvalidOutputError();
      const response = formatMcpErrorResponse(error);

      expect(response._meta?.stack).toBeDefined();
    });
  });
});

describe('toMcpError with an authorities refusal', () => {
  const denied = new AuthorityDeniedError({ entryType: 'Tool', entryName: 'delete_user', deniedBy: 'profile:admin' });

  it('keeps it public, with the AUTHORITY_DENIED code and a 403', () => {
    const mcpError = toMcpError(denied);

    expect(mcpError).toBeInstanceOf(AuthorityDeniedMcpError);
    expect(isPublicError(mcpError)).toBe(true);
    expect(formatMcpErrorResponse(denied, false)._meta).toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(formatMcpErrorResponse(denied, false).content[0]).toMatchObject({
      text: 'Access denied to Tool "delete_user"',
    });
  });

  it('keeps the -32003 JSON-RPC error, naming the entry only (#1751)', () => {
    expect((toMcpError(denied) as AuthorityDeniedMcpError).toJsonRpcError()).toEqual({
      code: -32003,
      message: 'Access denied to Tool "delete_user"',
      data: {},
    });
  });

  describe('isClientFacingError', () => {
    it('is true for a public error and for an authorities refusal', () => {
      const denied = new AuthorityDeniedError({ entryType: 'Tool', entryName: 'delete_user', deniedBy: 'roles' });

      expect(isClientFacingError(new ToolNotFoundError('my_tool'))).toBe(true);
      expect(isClientFacingError(denied)).toBe(true);
    });

    it('is true for every FrontMCP error, internal ones and guard errors included, so each keeps its code', () => {
      expect(isClientFacingError(new ToolExecutionError('my_tool'))).toBe(true);
      expect(isClientFacingError(new ConcurrencyLimitError('deploy', 1))).toBe(true);
    });

    it('is false for an error that is not a FrontMCP error', () => {
      expect(isClientFacingError(new Error('boom'))).toBe(false);
      expect(isClientFacingError(Object.assign(new Error('look-alike'), { code: 'TOOL_NOT_FOUND' }))).toBe(false);
    });
  });

  describe('guard errors', () => {
    it('answers a guard limit with its own code and status, as a public error', () => {
      const mapped = toMcpError(new ConcurrencyLimitError('deploy', 1));

      expect(mapped).toBeInstanceOf(GuardLimitMcpError);
      expect(mapped.isPublic).toBe(true);
      expect(mapped.code).toBe('CONCURRENCY_LIMIT');
      expect(mapped.statusCode).toBe(429);
    });

    it('answers a storage outage with a public 503 that keeps the store detail in the log (#680)', () => {
      const outage = new GuardStorageUnavailableError(
        'redis',
        new Error('connect ECONNREFUSED 10.0.0.3:6379'),
        'runtime',
      );
      const mapped = toMcpError(outage) as GuardLimitMcpError;

      expect(mapped).toBeInstanceOf(GuardLimitMcpError);
      expect(mapped.isPublic).toBe(true);
      expect(mapped.statusCode).toBe(503);
      expect(mapped.getPublicMessage()).not.toContain('10.0.0.3');
      expect(mapped.getInternalMessage()).toContain('10.0.0.3');

      const response = formatMcpErrorResponse(outage, false);
      expect(response.isError).toBe(true);
      expect(response._meta?.code).toBe('GUARD_STORAGE_UNAVAILABLE');
      expect(response.content[0].text).toContain('temporarily unavailable');
      expect(response.content[0].text).not.toContain('ECONNREFUSED');
    });

    it('keeps the execution timeout message for the client', () => {
      const response = formatMcpErrorResponse(new ExecutionTimeoutError('deploy', 50), false);

      expect(response._meta?.code).toBe('EXECUTION_TIMEOUT');
      expect(response.content[0].text).toContain('timed out after 50ms');
    });
  });
});

describe('Remedies', () => {
  const remedy = { say: 'Turn on Reviews in Settings', tool: 'settings_set', args: { feature: 'reviews' } };

  it('builds a public refusal with refused(), a 403 REFUSED by default', () => {
    const error = refused('Reviews are off', { remedy });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect(error.message).toBe('Reviews are off');
    expect(error.code).toBe('REFUSED');
    expect(error.statusCode).toBe(403);
    expect(error.remedy).toEqual(remedy);
  });

  it('takes the code and status a refusal names', () => {
    const error = refused('Run setup first', { code: 'SETUP_REQUIRED', status: 412 });

    expect(error.code).toBe('SETUP_REQUIRED');
    expect(error.statusCode).toBe(412);
    expect(error.remedy).toBeUndefined();
  });

  it('appends the remedy to a tool-call error result as a line, and keeps it in _meta', () => {
    const response = formatMcpErrorResponse(refused('Reviews are off', { code: 'FEATURE_OFF', remedy }), false);

    expect(response.isError).toBe(true);
    expect(response.content).toHaveLength(1);
    expect(response.content[0].text).toBe(
      'Reviews are off\nTo fix: Turn on Reviews in Settings (call settings_set with {"feature":"reviews"})',
    );
    expect(response._meta?.code).toBe('FEATURE_OFF');
    expect(response._meta?.remedy).toEqual(remedy);
  });

  it('writes a remedy without a tool as its sentence only, and one without args with the tool alone', () => {
    const sayOnly = formatMcpErrorResponse(refused('Reviews are off', { remedy: { say: 'Ask an admin' } }), false);
    const toolOnly = formatMcpErrorResponse(
      refused('Reviews are off', { remedy: { say: 'Run setup', tool: 'setup_run' } }),
      false,
    );

    expect(sayOnly.content[0].text).toBe('Reviews are off\nTo fix: Ask an admin');
    expect(toolOnly.content[0].text).toBe('Reviews are off\nTo fix: Run setup (call setup_run)');
  });

  it('leaves an error result without a remedy as it was', () => {
    const response = formatMcpErrorResponse(new PublicMcpError('Order is archived'), false);

    expect(response.content[0].text).toBe('Order is archived');
    expect(response._meta).not.toHaveProperty('remedy');
  });

  it('names the environment an unavailable entry needs', () => {
    const error = new EntryUnavailableError('Tool', 'deploy', { env: ['production', 'staging'], os: ['linux'] }, {}, [
      'env',
      'os',
    ]);

    expect(error.remedy).toEqual({
      say: 'Run the server where env is production or staging and os is linux to use this tool.',
    });
  });

  it('gives no remedy for an entry no environment can offer', () => {
    expect(new EntryUnavailableError('Tool', 'never', { env: [] }, {}, ['env']).remedy).toBeUndefined();
    expect(new EntryUnavailableError('Prompt', 'brief').remedy).toBeUndefined();
  });
});

describe('EntryUnavailableError and the environment it describes', () => {
  const originalEnv = process.env['NODE_ENV'];
  const host = { os: 'linux', runtime: 'node', deployment: 'standalone', provider: 'docker', target: 'node' };
  const unavailable = () =>
    new EntryUnavailableError('Resource', 'desk://config', { os: ['linux'], runtime: ['deno'] }, host, ['runtime']);

  afterEach(() => {
    process.env['NODE_ENV'] = originalEnv;
  });

  it('tells a client in production which axes did not match, and not what the entry requires or where the server runs', () => {
    process.env['NODE_ENV'] = 'production';
    const error = unavailable();

    expect(error.getPublicMessage()).toBe(
      'Resource "desk://config" is not available in the current environment (missing axes: runtime)',
    );
    expect(error.toJsonRpcError().data).toEqual({
      entryType: 'Resource',
      entry: 'desk://config',
      missingAxes: ['runtime'],
    });
    expect(formatMcpErrorResponse(error, false).content[0].text).toBe(
      'Resource "desk://config" is not available in the current environment (missing axes: runtime)\n' +
        'To fix: Run the server where runtime is deno to use this resource.',
    );
  });

  it("leaves the host out of a tool result's _meta in production, and keeps it there in development", () => {
    process.env['NODE_ENV'] = 'production';
    const inProduction = unavailable().toMcpError(false)._meta;
    expect(inProduction).toMatchObject({ missingAxes: ['runtime'] });
    expect(inProduction).not.toHaveProperty('constraint');
    expect(inProduction).not.toHaveProperty('context');

    process.env['NODE_ENV'] = 'development';
    expect(unavailable().toMcpError(true)._meta).toMatchObject({
      missingAxes: ['runtime'],
      constraint: { os: ['linux'], runtime: ['deno'] },
      context: host,
    });
  });

  it('keeps the full message for the server log in production', () => {
    process.env['NODE_ENV'] = 'production';

    expect(unavailable().message).toContain('(requires: {"os":["linux"],"runtime":["deno"]})');
    expect(unavailable().message).toContain('"provider":"docker"');
  });

  it('tells a developer what the entry requires and where the server runs outside production', () => {
    process.env['NODE_ENV'] = 'development';
    const error = unavailable();

    expect(error.getPublicMessage()).toBe(error.message);
    expect(error.getPublicMessage()).toContain('(current: {"os":"linux"');
    expect(error.toJsonRpcError().data).toEqual({
      entryType: 'Resource',
      entry: 'desk://config',
      missingAxes: ['runtime'],
      constraint: { os: ['linux'], runtime: ['deno'] },
      context: host,
    });
  });
});
