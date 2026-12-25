import { parseInstallSource } from '../types';

describe('install types', () => {
  describe('parseInstallSource', () => {
    it('should detect local path starting with ./', () => {
      const result = parseInstallSource('./my-app');
      expect(result.type).toBe('local');
      expect(result.ref).toBe('./my-app');
    });

    it('should detect local path starting with ../', () => {
      const result = parseInstallSource('../my-app');
      expect(result.type).toBe('local');
      expect(result.ref).toBe('../my-app');
    });

    it('should detect local absolute path', () => {
      const result = parseInstallSource('/home/user/my-app');
      expect(result.type).toBe('local');
      expect(result.ref).toBe('/home/user/my-app');
    });

    it.each(['.', '..', '.\\my-app', 'C:\\apps\\my-app', 'D:/apps/my-app'])(
      'should detect %s as a local path (#768)',
      (source) => {
        expect(parseInstallSource(source)).toEqual({ type: 'local', ref: source });
      },
    );

    it('should refuse dotted names, which npm reads as directories, rather than treat them as local paths', () => {
      expect(() => parseInstallSource('.hidden-pkg')).toThrow('Unsupported install source ".hidden-pkg"');
      expect(() => parseInstallSource('..pkg')).toThrow('Unsupported install source "..pkg"');
    });

    it.each([
      'demo-app',
      'demo-app@1.2.3',
      'demo-app@^1.2.0',
      'demo-app@>=1 <2',
      'demo-app@latest',
      '@acme/demo-app@next',
      'demo@npm:@acme/demo-app@1.0.0',
      'demo-app@https://registry.example.com/demo-app-1.0.0.tgz',
      'https://registry.example.com/demo-app/-/demo-app-1.0.0.tgz',
      'https://example.com/demo-app.tar?token=1',
      'https://packages.example.test/download/42',
      'https://github.com/acme/demo-app/archive/v1.tar.gz',
      'https://github.com/acme/demo-app/releases/download/v1/package',
      'https://gitlab.com/acme/demo-app/-/package_files/7/download',
      'https://bitbucket.org/acme/demo-app/get/v1',
    ])('keeps %s, a registry package or a tarball, with npm', (source) => {
      expect(parseInstallSource(source)).toEqual({ type: 'npm', ref: source });
    });

    it.each([
      ['demo-app-1.0.0.tgz', './demo-app-1.0.0.tgz'],
      ['vendor/archives/demo-app.tar.gz', './vendor/archives/demo-app.tar.gz'],
      ['packages/@acme/demo-app.tgz', './packages/@acme/demo-app.tgz'],
      ['demo-app@demo-app-1.0.0.tgz', './demo-app-1.0.0.tgz'],
      ['demo-app@/srv/demo-app-1.0.0.tgz', '/srv/demo-app-1.0.0.tgz'],
      ['demo-app@C:/apps/demo-app-1.0.0.tgz', 'C:/apps/demo-app-1.0.0.tgz'],
      ['demo-app@C:\\apps\\demo-app-1.0.0.tgz', 'C:\\apps\\demo-app-1.0.0.tgz'],
      ['demo-app@file:../demo-app-1.0.0.tgz', 'file:../demo-app-1.0.0.tgz'],
      ['file:../demo-app-1.0.0.tgz', 'file:../demo-app-1.0.0.tgz'],
      ['~/demo-app.tgz', '~/demo-app.tgz'],
    ])('gives npm the archive %s as the path %s', (source, ref) => {
      expect(parseInstallSource(source)).toEqual({ type: 'npm', ref });
    });

    it.each([
      ['acme/demo-app', 'github:acme/demo-app'],
      ['acme/demo.app', 'github:acme/demo.app'],
      ['acme/demo-app.tgz', 'github:acme/demo-app.tgz'],
      ['git://example.com/acme/demo-app', 'git://example.com/acme/demo-app'],
      ['ssh://git@example.com/acme/demo-app', 'ssh://git@example.com/acme/demo-app'],
      ['https://github.com/acme/demo-app', 'https://github.com/acme/demo-app'],
      ['https://www.gitlab.com/acme/demo-app', 'https://www.gitlab.com/acme/demo-app'],
      ['https://github.com/acme/demo-app/tree/v1', 'https://github.com/acme/demo-app.git#v1'],
      ['https://www.github.com/acme/demo-app/tree/release/1.x/', 'https://github.com/acme/demo-app.git#release/1.x'],
      ['https://github.com/acme/demo-app/tree/release%2F1.x', 'https://github.com/acme/demo-app.git#release/1.x'],
      ['https://github.com/acme/demo-app.tgz', 'https://github.com/acme/demo-app.tgz'],
      ['git@github.com:acme/demo-app.tgz', 'git@github.com:acme/demo-app.tgz'],
      ['https://github.com/acme/demo-app#v1', 'https://github.com/acme/demo-app#v1'],
      ['git://example.com/acme/demo-app#v1.0.0', 'git://example.com/acme/demo-app#v1.0.0'],
      ['git@example.com:acme/demo-app', 'git@example.com:acme/demo-app'],
    ])('clones %s, which npm would fetch from git, as a git source', (source, ref) => {
      expect(parseInstallSource(source)).toEqual({ type: 'git', ref });
    });

    it.each([
      'acme/demo-app#main',
      'gitlab:acme/demo-app',
      'bitbucket:acme/demo-app',
      'gist:abcdef',
      'demo-app@github:acme/demo-app',
      'demo-app@acme/demo-app',
      'demo-app@git+https://example.com/acme/demo-app.git#v1',
      'demo-app@https://example.com/acme/demo-app',
      'acme/demo-app.tgz#main',
      'demo-app@acme/demo-app.tgz',
      'demo-app@github:acme/demo-app.tgz',
      '@acme/demo-app@git+https://example.com/acme/demo-app.tgz',
      'demo-app@git://example.com/acme/demo-app.tar.gz',
      'demo-app@git@example.com:acme/demo-app.tgz',
      'builds/10:00/demo-app.tgz',
      'demo-app@https://github.com/acme/demo-app.tgz',
      'demo-app@file:../demo-app',
      'demo@npm:acme/demo-app',
      'file:../demo-app',
      '~/demo-app',
      '-x.tgz',
      '--prefix=/tmp/elsewhere',
    ])('refuses %s, naming the forms it takes', (source) => {
      expect(() => parseInstallSource(source)).toThrow(
        `Unsupported install source "${source}". Use a package name (name or name@version), a tarball, a local path, ` +
          'github:owner/repo, or a git URL.',
      );
    });

    it('should detect github: prefix as git', () => {
      const result = parseInstallSource('github:user/repo');
      expect(result.type).toBe('git');
      expect(result.ref).toBe('github:user/repo');
    });

    it('should detect git+ prefix as git', () => {
      const result = parseInstallSource('git+https://github.com/user/repo.git');
      expect(result.type).toBe('git');
    });

    it('should detect .git suffix as git', () => {
      const result = parseInstallSource('https://github.com/user/repo.git');
      expect(result.type).toBe('git');
    });

    it('should default to npm for package names', () => {
      const result = parseInstallSource('@company/my-mcp');
      expect(result.type).toBe('npm');
      expect(result.ref).toBe('@company/my-mcp');
    });

    it('should default to npm for unscoped packages', () => {
      const result = parseInstallSource('my-mcp-server');
      expect(result.type).toBe('npm');
      expect(result.ref).toBe('my-mcp-server');
    });
  });
});
