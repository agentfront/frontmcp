/** `load_skill` audit records name the bundle version the skill was loaded from, not the bundle active now. */
import { BundleStore, SkillAuditWriterToken } from '@frontmcp/adapters/skills';
import type { FrontMcpLogger, ToolContext } from '@frontmcp/sdk';

import { SkillReadAudit } from '../audit/skill-read-audit';

function contextWith(writer: { writeSkillLoad: jest.Mock; writeSkillSearch: jest.Mock }): ToolContext {
  return {
    authInfo: { user: { sub: 'caller' } },
    tryGet: (token: unknown) => (token === SkillAuditWriterToken ? writer : undefined),
    get: (token: unknown) => {
      if (token !== BundleStore) throw new Error('unexpected token');
      return { current: () => ({ bundleId: 'acme:billing', version: '2.0.0' }) };
    },
  } as unknown as ToolContext;
}

describe('SkillReadAudit', () => {
  const logger = { warn: jest.fn() } as unknown as FrontMcpLogger;

  it('records the version of the bundle the loaded skill came from', () => {
    const writer = { writeSkillLoad: jest.fn().mockResolvedValue(undefined), writeSkillSearch: jest.fn() };
    const audit = SkillReadAudit.of(contextWith(writer), logger);

    audit?.load({ skillId: 'invoices' }, 'invoices', '1.0.0');
    audit?.load({ skillId: 'refunds' }, 'refunds');

    expect(writer.writeSkillLoad.mock.calls.map(([record]) => [record.skillId, record.bundleVersion])).toEqual([
      ['invoices', '1.0.0'],
      ['refunds', '2.0.0'],
    ]);
  });
});
