/**
 * The files of a skill served under a nested `skillPath` are read at the URIs `skills/get` lists for them, and one
 * skill's path never opens another skill's files.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Skill } from '../../../common';

async function referencesWith(text: string): Promise<string> {
  const folder = await mkdtemp(joinPath(tmpdir(), 'nested-path-'));
  await mkdir(folder, { recursive: true });
  await writeFile(joinPath(folder, 'limits.md'), text);
  return folder;
}

async function readerOfNestedSkills() {
  const refunds = await referencesWith('Up to 100.');
  const vip = await referencesWith('Up to 1000.');
  const secret = await referencesWith('For admins.');

  @Skill({
    name: 'refunds',
    description: 'Refunds',
    instructions: 'Refund.',
    skillPath: ['acme', 'billing', 'refunds'],
    resources: { references: refunds },
  })
  class RefundsSkill {}

  @Skill({
    name: 'vip',
    description: 'Refunds of big customers',
    instructions: 'Refund more.',
    skillPath: ['acme', 'billing', 'vip'],
    resources: { references: vip },
  })
  class VipSkill {}

  @Skill({
    name: 'audit',
    description: 'Audit',
    instructions: 'Audit.',
    skillPath: ['acme', 'admin', 'audit'],
    authorities: { roles: { any: ['admin'] } },
    resources: { references: secret },
  })
  class AuditSkill {}

  @App({ id: 'desk', name: 'Desk', skills: [RefundsSkill, VipSkill, AuditSkill] })
  class DeskApp {}
  const { handler } = await createTestFetchServer({
    info: { name: 'nested-path-files', version: '1.0.0' },
    apps: [DeskApp],
    authorities: { claimsMapping: { roles: 'roles' } },
  });
  return async (uri: string) => {
    const { message } = await rpc20260728(handler, 'resources/read', { uri });
    const contents = message.result?.['contents'] as Array<{ text: string }> | undefined;
    return contents?.[0].text ?? message.error?.code;
  };
}

describe('files of a skill with a nested path', () => {
  it('are read under its path', async () => {
    const read = await readerOfNestedSkills();

    expect(await read('skill://acme/billing/refunds/references/limits.md')).toBe('Up to 100.');
    expect(await read('skill://acme/billing/vip/references/limits.md')).toBe('Up to 1000.');
  });

  it('are not found under a part of its path, or by a caller who may not read the skill', async () => {
    const read = await readerOfNestedSkills();

    expect(await read('skill://acme/billing/references/limits.md')).toBe(-32602);
    expect(await read('skill://acme/admin/audit/references/limits.md')).toBe(-32602);
    expect(await read('skill://acme/billing/refunds/../vip/references/limits.md')).toBe(-32602);
    expect(await read('skill://acme/billing/refunds/%2e%2e/vip/references/limits.md')).toBe(-32602);
  });
});
