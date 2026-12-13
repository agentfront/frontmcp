import { resolveToolVisibility, type ToolVisibility } from '../tool.metadata';

describe('resolveToolVisibility', () => {
  it('defaults to public when no flags set', () => {
    expect(resolveToolVisibility({})).toBe<ToolVisibility>('public');
  });

  it('returns explicit visibility when set', () => {
    expect(resolveToolVisibility({ visibility: 'public' })).toBe('public');
    expect(resolveToolVisibility({ visibility: 'hidden' })).toBe('hidden');
    expect(resolveToolVisibility({ visibility: 'internal' })).toBe('internal');
  });
});
