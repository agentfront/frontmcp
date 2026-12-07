import { frontMcpLocalAppMetadataSchema } from '../app.metadata';
import { frontMcpMetadataSchema } from '../front-mcp.metadata';
import {
  ALWAYS_PARSED_APP_KEYS,
  ALWAYS_PARSED_CONFIG_KEYS,
  parseSetConfigKeys,
  safeParseSetAppKeys,
  safeParseSetConfigKeys,
} from '../set-config-keys.parse';
import { ALWAYS_PARSED_TOOL_KEYS, parseSetToolKeys } from '../set-tool-keys.parse';
import { frontMcpToolMetadataSchema } from '../tool.metadata';

const minimalApps = [{ name: 'remote-app', urlType: 'url', url: 'https://example.com' }];

describe('parseSetConfigKeys', () => {
  it.each([
    ['the required keys alone', { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps }],
    [
      'options a direct server sets',
      {
        info: { name: 'demo', version: '1.0.0' },
        apps: minimalApps,
        serve: false,
        logging: { level: 2 },
        http: undefined,
        pagination: { tools: { pageSize: 5 } },
      },
    ],
    [
      'redis with transport persistence',
      {
        info: { name: 'demo', version: '1.0.0' },
        apps: minimalApps,
        redis: { host: 'localhost' },
        transport: { persistence: {} },
      },
    ],
    [
      'split by app',
      { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, splitByApp: true, auth: { mode: 'public' } },
    ],
  ])('parses %s as frontMcpMetadataSchema does', (_, input) => {
    expect(parseSetConfigKeys(input as never)).toEqual(frontMcpMetadataSchema.parse(input));
  });

  it('fails where frontMcpMetadataSchema fails', () => {
    const input = { apps: minimalApps, logging: { level: 'loud' } };

    expect(() => parseSetConfigKeys(input as never)).toThrow();
    expect(frontMcpMetadataSchema.safeParse(input).success).toBe(false);
  });

  it('names every key that parses to a value or an error when it is left out', () => {
    const [multiAppSchema, splitByAppSchema] = frontMcpMetadataSchema.in.options;
    const shapes: Record<string, { safeParse(value: undefined): { success: boolean; data?: unknown } }>[] = [
      multiAppSchema.shape,
      splitByAppSchema.shape,
    ];
    const keysWithoutUndefined = shapes.flatMap((shape) =>
      Object.keys(shape).filter((key) => {
        const result = shape[key].safeParse(undefined);
        return !result.success || result.data !== undefined;
      }),
    );

    expect([...new Set(keysWithoutUndefined)].sort()).toEqual([...ALWAYS_PARSED_CONFIG_KEYS].sort());
  });

  it.each([
    ['public', { mode: 'public' }],
    ['static', { mode: 'static', tokens: ['a'.repeat(32)] }],
    ['transparent', { mode: 'transparent', provider: 'https://auth.example.com' }],
    ['local', { mode: 'local' }],
    ['remote', { mode: 'remote', provider: 'https://idp.example.com', clientId: 'client' }],
  ])('parses auth in %s mode with that mode alone, as frontMcpMetadataSchema does', (_, auth) => {
    const input = { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, auth };

    const parsed = safeParseSetConfigKeys(input);

    expect(parsed.success).toBe(true);
    expect(parsed).toEqual(frontMcpMetadataSchema.safeParse(input));
  });

  it.each([
    ['an unknown auth mode', { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, auth: { mode: 'open' } }],
    [
      'a public mode with a bad key',
      { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, auth: { mode: 'public', issuer: 3 } },
    ],
    ['a bad option', { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, http: { port: 'eighty' } }],
    ['a removed option', { info: { name: 'demo', version: '1.0.0' }, apps: minimalApps, session: {} }],
    ['no config', undefined],
  ])('refuses %s with the error frontMcpMetadataSchema gives', (_, input) => {
    const parsed = safeParseSetConfigKeys(input);

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual(frontMcpMetadataSchema.safeParse(input).error?.issues);
  });
});

describe('safeParseSetAppKeys', () => {
  it.each([
    ['a name alone', { name: 'crm' }],
    ['tools, an id and a passthrough key', { name: 'crm', id: 'crm', tools: [], custom: { a: 1 } }],
    ['auth in transparent mode', { name: 'crm', auth: { mode: 'transparent', provider: 'https://auth.example.com' } }],
    ['standalone', { name: 'crm', standalone: 'includeInParent' }],
  ])('parses %s as frontMcpLocalAppMetadataSchema does', (_, input) => {
    const parsed = safeParseSetAppKeys(input);

    expect(parsed.success).toBe(true);
    expect(parsed).toEqual(frontMcpLocalAppMetadataSchema.safeParse(input));
  });

  it.each([
    ['no name', { tools: [] }],
    ['a bad auth', { name: 'crm', auth: { mode: 'public', issuer: 3 } }],
    ['bad tools', { name: 'crm', tools: 'all' }],
  ])('refuses %s with the error frontMcpLocalAppMetadataSchema gives', (_, input) => {
    const parsed = safeParseSetAppKeys(input);

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual(frontMcpLocalAppMetadataSchema.safeParse(input).error?.issues);
  });

  it('names every app key that parses to a value or an error when it is left out', () => {
    const { shape } = frontMcpLocalAppMetadataSchema as unknown as {
      shape: Record<string, { safeParse(value: undefined): { success: boolean; data?: unknown } }>;
    };
    const keys = Object.keys(shape).filter((key) => {
      const result = shape[key].safeParse(undefined);
      return !result.success || result.data !== undefined;
    });

    expect(keys.sort()).toEqual([...ALWAYS_PARSED_APP_KEYS].sort());
  });
});

describe('parseSetToolKeys', () => {
  const inputSchema = {};

  it.each([
    ['a name and input alone', { name: 'add', inputSchema }],
    [
      'annotations, a rate limit and a passthrough key',
      { name: 'add', inputSchema, annotations: { readOnlyHint: true }, rateLimit: { maxRequests: 5 }, custom: 1 },
    ],
  ])('parses %s as frontMcpToolMetadataSchema does', (_, input) => {
    expect(parseSetToolKeys(input)).toEqual(frontMcpToolMetadataSchema.parse(input));
  });

  it('refuses a tool without a name with the error frontMcpToolMetadataSchema gives', () => {
    const input = { inputSchema, tags: [''] };

    expect(() => parseSetToolKeys(input)).toThrow(frontMcpToolMetadataSchema.safeParse(input).error?.message);
  });

  it('names every tool key that parses to a value or an error when it is left out', () => {
    const { shape } = frontMcpToolMetadataSchema as unknown as {
      shape: Record<string, { safeParse(value: undefined): { success: boolean; data?: unknown } }>;
    };
    const keys = Object.keys(shape).filter((key) => {
      const result = shape[key].safeParse(undefined);
      return !result.success || result.data !== undefined;
    });

    expect(keys.sort()).toEqual([...ALWAYS_PARSED_TOOL_KEYS].sort());
  });
});
