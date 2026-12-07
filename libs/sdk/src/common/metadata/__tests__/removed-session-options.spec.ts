/**
 * `@FrontMcp({ session })` and `transport.sessionMode` are removed in 2.0 (BC2-053): a config that sets them fails
 * validation with a message naming the replacement.
 */
import { frontMcpBaseSchema } from '../front-mcp.metadata';

const base = { info: { name: 'removed-options', version: '1.0.0' }, apps: [] };

function issuesOf(config: object): string[] {
  return frontMcpBaseSchema.safeParse({ ...base, ...config }).error?.issues.map((issue) => issue.message) ?? [];
}

describe('the pre-1.0 session options (BC2-053)', () => {
  it.each([{ sessionMode: 'stateless' }, { platformDetection: { customOnly: true } }, {}])(
    'refuses session %j',
    (session) => {
      expect(issuesOf({ session })).toEqual([expect.stringContaining('session is removed (BC2-053)')]);
    },
  );

  it.each(['stateful', 'stateless'])('refuses transport.sessionMode %p', (sessionMode) => {
    expect(issuesOf({ transport: { sessionMode } })).toEqual([
      expect.stringContaining('transport.sessionMode is removed (BC2-053)'),
    ]);
  });

  it('accepts a config without them', () => {
    expect(issuesOf({ transport: { protocol: 'stateless-api' } })).toEqual([]);
  });
});
