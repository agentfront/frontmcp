import { frontMcpMetadataSchema } from '../../common';
import { ALWAYS_PARSED_CONFIG_KEYS, parseSetConfigKeys } from '../set-config-keys.parse';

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
});
