/**
 * `findSkillByPath` resolves a `skill://<skill-path>/SKILL.md` path: the exact path first, then the
 * name, and then, for a single segment, a deprecated alias: the id of a skill addressed by its name, or
 * the name or id of a runtime skill published under a name derived from its id (`Invoices` at `invoices`).
 */
import type { ScopeEntry, SkillEntry } from '../../../common';
import { findSkillByPath } from '../sep-2640.resource-helpers';

function skill(metadata: { id?: string; name: string; skillPath?: string[] }): SkillEntry {
  const segments = metadata.skillPath?.length ? metadata.skillPath : [metadata.name];
  return {
    // As SkillInstance does: an entry's name is its id when it has one.
    name: metadata.id ?? metadata.name,
    metadata,
    getSkillPath: () => segments.join('/'),
  } as unknown as SkillEntry;
}

const warn = jest.fn();

function scopeWith(skills: SkillEntry[]): ScopeEntry {
  return {
    skills: { hasAny: () => skills.length > 0, getSkills: () => skills },
    logger: { warn },
  } as unknown as ScopeEntry;
}

describe('findSkillByPath', () => {
  const invoices = skill({ id: 'invoices', name: 'Invoices' });
  const ledger = skill({ id: 'ledger-id', name: 'ledger' });
  const refunds = skill({ id: 'refunds', name: 'refunds', skillPath: ['acme', 'billing', 'refunds'] });
  const plain = skill({ name: 'git-workflow' });
  const scope = scopeWith([invoices, ledger, refunds, plain]);

  beforeEach(() => warn.mockClear());

  it('finds a skill by the path skill://index.json lists', () => {
    expect(findSkillByPath(scope, 'Invoices')).toBe(invoices);
    expect(findSkillByPath(scope, 'acme/billing/refunds')).toBe(refunds);
    expect(findSkillByPath(scope, 'git-workflow')).toBe(plain);
    expect(warn).not.toHaveBeenCalled();
  });

  it('finds a skill addressed by its name at the same URI with its id, a deprecated alias it warns about once', () => {
    expect(findSkillByPath(scope, 'ledger-id')).toBe(ledger);
    expect(findSkillByPath(scope, 'ledger-id')).toBe(ledger);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('skill://ledger-id/ is a deprecated alias of skill://ledger/');
  });

  it('finds a runtime skill published under a name derived from its id by its own name and id', () => {
    const published = skill({ id: 'Pet_Catalog', name: 'Pet catalog', skillPath: ['pet-catalog'] });
    const scoped = scopeWith([published]);

    expect(findSkillByPath(scoped, 'pet-catalog')).toBe(published);
    expect(findSkillByPath(scoped, 'Pet catalog')).toBe(published);
    expect(findSkillByPath(scoped, 'Pet_Catalog')).toBe(published);
  });

  it('does not take an id for a skill with an explicit skillPath, or in a multi-segment path', () => {
    const other = skill({ id: 'ledger', name: 'refunds-ledger', skillPath: ['acme', 'ledger'] });
    const scoped = scopeWith([other, invoices]);

    expect(findSkillByPath(scoped, 'ledger')).toBeUndefined();
    expect(findSkillByPath(scoped, 'acme/invoices')).toBeUndefined();
  });

  it('prefers a skill whose path is the segment over one whose id is', () => {
    const named = skill({ name: 'reports' });
    const aliased = skill({ id: 'reports', name: 'Reports' });

    expect(findSkillByPath(scopeWith([aliased, named]), 'reports')).toBe(named);
  });

  it('finds nothing for an unknown path', () => {
    expect(findSkillByPath(scope, 'nothing-here')).toBeUndefined();
  });
});
