/**
 * Options removed in 2.0 fail with a message naming their entry and replacement: a tool's `hideFromDiscovery`
 * (BC2-181), a provider scope of `'session'` or `'request'` (BC2-180) and `availableWhen.platform` (BC2-182).
 */
import 'reflect-metadata';

import { Tool } from '../../decorators';
import { frontMcpProviderMetadataSchema } from '../provider.metadata';
import { parseSetToolKeys } from '../set-tool-keys.parse';

const tool = { name: 'reset', inputSchema: {} };

describe('options removed in 2.0', () => {
  it.each([true, false])("refuses a tool's hideFromDiscovery: %p, naming visibility (BC2-181)", (hideFromDiscovery) => {
    expect(() => parseSetToolKeys({ ...tool, hideFromDiscovery })).toThrow(
      "A tool's hideFromDiscovery is removed (BC2-181): use visibility: 'hidden'",
    );
  });

  it("fails @Tool with hideFromDiscovery, and keeps visibility: 'hidden'", () => {
    const decorate = (metadata: object) => (Tool(metadata as never) as (target: object) => void)(class Reset {});

    expect(() => decorate({ ...tool, hideFromDiscovery: true })).toThrow('BC2-181');
    expect(parseSetToolKeys({ ...tool, visibility: 'hidden' })).toMatchObject({ visibility: 'hidden' });
    expect(parseSetToolKeys(tool)).not.toHaveProperty('hideFromDiscovery');
  });

  it.each(['session', 'request'])(
    "refuses a provider scope of '%s', naming ProviderScope.CONTEXT (BC2-180)",
    (scope) => {
      expect(frontMcpProviderMetadataSchema.safeParse({ name: 'cart', scope }).error?.issues[0]?.message).toBe(
        "scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT",
      );
    },
  );

  it('refuses availableWhen.platform on a tool, naming os (BC2-182)', () => {
    expect(() => parseSetToolKeys({ ...tool, availableWhen: { platform: ['darwin'] } })).toThrow(
      'availableWhen.platform is removed (BC2-182): use availableWhen.os',
    );
    expect(parseSetToolKeys({ ...tool, availableWhen: { os: ['darwin'] } }).availableWhen).toEqual({ os: ['darwin'] });
  });
});
