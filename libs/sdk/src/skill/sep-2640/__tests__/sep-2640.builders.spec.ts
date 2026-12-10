/**
 * SEP-2640 builders tests — SKILL.md round-trip serialisation.
 */

import 'reflect-metadata';

import { loadYaml } from '@frontmcp/utils';

import type { SkillContent } from '../../../common/interfaces';
import { serializeSkillMd } from '../sep-2640.builders';

describe('SEP-2640 builders', () => {
  describe('serializeSkillMd', () => {
    it('emits frontmatter with required fields first', () => {
      const skill: SkillContent = {
        id: 'demo',
        name: 'demo',
        description: 'Demo skill',
        instructions: '# Step 1\nDo a thing',
        tools: [],
      };
      const md = serializeSkillMd(skill);
      expect(md).toMatch(/^---\nname: demo\ndescription: Demo skill\n---\n/);
      expect(md).toContain('# Step 1\nDo a thing');
    });

    it('includes spec fields when present', () => {
      const skill: SkillContent = {
        id: 'demo',
        name: 'demo',
        description: 'Demo',
        instructions: 'body',
        tools: [
          { name: 'github_get_pr', purpose: 'fetch PR' },
          { name: 'github_add_comment', required: true },
          { name: 'simple-tool' },
        ],
        license: 'MIT',
        compatibility: 'Node 20+',
        allowedTools: 'Read Edit Bash(git status)',
        specMetadata: { docs: 'https://example.com' },
      };
      const md = serializeSkillMd(skill);
      const fmMatch = md.match(/^---\n([\s\S]*?)\n---/);
      if (!fmMatch) {
        throw new Error('Expected SKILL.md frontmatter block');
      }
      const fm = loadYaml(fmMatch[1]) as Record<string, unknown>;
      expect(fm['license']).toBe('MIT');
      expect(fm['compatibility']).toBe('Node 20+');
      expect(fm['allowed-tools']).toBe('Read Edit Bash(git status)');
      expect(fm['metadata']).toEqual({ docs: 'https://example.com' });
      expect(fm['tools']).toEqual([
        { name: 'github_get_pr', purpose: 'fetch PR' },
        { name: 'github_add_comment', required: true },
        'simple-tool',
      ]);
    });

    it('round-trips through frontmatter parser', () => {
      const skill: SkillContent = {
        id: 'rt',
        name: 'rt',
        description: 'Round-trip test',
        instructions: '# Heading\n\nBody paragraph.',
        tools: [],
      };
      const md = serializeSkillMd(skill);
      // The body must be exactly preserved after the frontmatter block.
      expect(md).toContain('# Heading\n\nBody paragraph.');
    });

    it('uses rawInstructions when provided', () => {
      const skill: SkillContent = {
        id: 'rt',
        name: 'rt',
        description: 'Test',
        instructions: 'body with auto-appended references',
        tools: [],
      };
      const md = serializeSkillMd(skill, '# Original\noriginal body');
      expect(md).toContain('# Original\noriginal body');
      expect(md).not.toContain('body with auto-appended references');
    });

    const refunds: SkillContent = {
      id: 'refunds',
      name: 'refunds',
      description: 'Refund orders.',
      instructions: '# Refunds',
      tools: [],
    };
    const refundOrder = {
      actionId: 'refundOrder',
      summary: 'Refunds an order.',
      description: 'Up to the amount paid.',
      inputJsonSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
      outputJsonSchema: { type: 'object' },
    };

    it('lists actions after the body, each with its summary, description and schemas', () => {
      const md = serializeSkillMd(refunds, undefined, { hint: 'Run one with `run`.', actions: [refundOrder] });

      expect(md.slice(md.indexOf('# Refunds'))).toBe(
        [
          '# Refunds',
          '## Actions',
          'Run one with `run`.',
          '### refundOrder',
          'Refunds an order.',
          'Up to the amount paid.',
          'Input:\n\n```json\n' + JSON.stringify(refundOrder.inputJsonSchema, null, 2) + '\n```',
          'Output:\n\n```json\n{\n  "type": "object"\n}\n```',
        ].join('\n\n') + '\n',
      );
    });

    it('has no Actions section when there are no actions to list', () => {
      expect(serializeSkillMd(refunds, undefined, { hint: 'Run one with `run`.', actions: [] })).toBe(
        serializeSkillMd(refunds),
      );
    });
  });
});
