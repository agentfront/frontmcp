import { isHiddenBelow, isHiddenTarget, joinPath, trimSlashes } from './path';

describe('Path Utils', () => {
  describe('trimSlashes', () => {
    it('should trim leading slashes', () => {
      expect(trimSlashes('/path')).toBe('path');
    });

    it('should trim trailing slashes', () => {
      expect(trimSlashes('path/')).toBe('path');
    });

    it('should trim both leading and trailing slashes', () => {
      expect(trimSlashes('/path/to/resource/')).toBe('path/to/resource');
    });

    it('should trim multiple slashes', () => {
      expect(trimSlashes('///multiple///')).toBe('multiple');
    });

    it('should handle path with no slashes', () => {
      expect(trimSlashes('no-slashes')).toBe('no-slashes');
    });

    it('should handle empty string', () => {
      expect(trimSlashes('')).toBe('');
    });

    it('should handle null/undefined', () => {
      expect(trimSlashes(null as any)).toBe('');
      expect(trimSlashes(undefined as any)).toBe('');
    });

    it('should handle only slashes', () => {
      expect(trimSlashes('///')).toBe('');
    });
  });

  describe('joinPath', () => {
    it('should join multiple segments', () => {
      expect(joinPath('api', 'v1', 'users')).toBe('/api/v1/users');
    });

    it('should handle segments with slashes', () => {
      expect(joinPath('/api/', '/v1/', '/users/')).toBe('/api/v1/users');
    });

    it('should filter empty segments', () => {
      expect(joinPath('', 'path', '')).toBe('/path');
    });

    it('should return empty string for no segments', () => {
      expect(joinPath()).toBe('');
    });

    it('should return empty string for all empty segments', () => {
      expect(joinPath('', '', '')).toBe('');
    });

    it('should handle single segment', () => {
      expect(joinPath('segment')).toBe('/segment');
    });

    it('should preserve internal slashes in segments', () => {
      // Note: trimSlashes on each part means internal structure is preserved
      expect(joinPath('a/b', 'c/d')).toBe('/a/b/c/d');
    });
  });

  describe('isHiddenBelow', () => {
    it.each([
      ['/app/skill', '/app/skill/.cache'],
      ['/app/skill', '/app/skill/docs/.cache/a.md'],
      ['/app/skill/', '/app/skill/..two'],
      ['/app/skill/docs', '/app/skill/.cache/a.md'],
      ['C:\\app\\skill', 'C:\\app\\skill\\.cache\\a.md'],
      ['', 'docs/.cache'],
    ])('from %s, %s is hidden', (root, path) => {
      expect(isHiddenBelow(root, path)).toBe(true);
    });

    it.each([
      ['/app/skill', '/app/skill/docs/a.b.md'],
      ['/home/.config/skill', '/home/.config/skill/docs/a.md'],
      ['/home/.config/skill', '/home/.config/shared/a.md'],
      ['/app/skill', '/app/skill'],
      ['', 'docs/a.md'],
    ])('from %s, %s is not hidden', (root, path) => {
      expect(isHiddenBelow(root, path)).toBe(false);
    });
  });

  it('isHiddenTarget takes the folders of a mounted Kubernetes volume, and no hidden file in them', () => {
    expect(isHiddenTarget('/app/skill', '/app/skill/..2026_12_30/guide.md')).toBe(false);
    expect(isHiddenTarget('/app/skill', '/app/skill/..2026_12_30/.env')).toBe(true);
    expect(isHiddenTarget('/app/skill', '/app/skill/.cache/guide.md')).toBe(true);
    expect(isHiddenTarget('/app/skill', '/app/skill/..notes')).toBe(true);
  });
});
