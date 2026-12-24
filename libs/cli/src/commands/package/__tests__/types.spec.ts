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
      ['acme/demo-app#main', 'github:acme/demo-app#main'],
      ['acme/demo-app.git', 'github:acme/demo-app.git'],
      ['acme/demo-app.tgz#main', 'github:acme/demo-app.tgz#main'],
      ['gitlab:acme/demo-app', 'https://gitlab.com/acme/demo-app.git'],
      ['gitlab:acme/tools/demo-app#v1', 'https://gitlab.com/acme/tools/demo-app.git#v1'],
      ['gitlab:acme/demo-app.git', 'https://gitlab.com/acme/demo-app.git'],
      ['bitbucket:acme/demo-app#v1', 'https://bitbucket.org/acme/demo-app.git#v1'],
      ['gist:0123abcd', 'https://gist.github.com/0123abcd.git'],
      ['gist:acme/0123abcd#v1', 'https://gist.github.com/0123abcd.git#v1'],
      ['sourcehut:~acme/demo-app#v1', 'https://git.sr.ht/~acme/demo-app#v1'],
      ['demo-app@acme/demo-app', 'github:acme/demo-app'],
      ['demo-app@acme/demo-app.tgz', 'github:acme/demo-app.tgz'],
      ['@acme/demo-app@github:acme/demo-app#v1', 'github:acme/demo-app#v1'],
      ['demo-app@gitlab:acme/demo-app', 'https://gitlab.com/acme/demo-app.git'],
      ['demo-app@git+https://example.com/acme/demo-app.git', 'git+https://example.com/acme/demo-app.git'],
      ['demo-app@git+https://example.com/acme/demo-app.git#v1', 'git+https://example.com/acme/demo-app.git#v1'],
      ['demo-app@git+https://example.com/acme/demo-app.tgz', 'git+https://example.com/acme/demo-app.tgz'],
      ['demo-app@git://example.com/acme/demo-app', 'git://example.com/acme/demo-app'],
      ['demo-app@ssh://git@example.com/acme/demo-app', 'ssh://git@example.com/acme/demo-app'],
      ['demo-app@git@example.com:acme/demo-app', 'git@example.com:acme/demo-app'],
      ['demo-app@https://example.com/acme/demo-app.git', 'https://example.com/acme/demo-app.git'],
      ['demo-app@https://github.com/acme/demo-app/tree/v1', 'https://github.com/acme/demo-app.git#v1'],
    ])('clones %s as a git source, a form the next major version refuses', (source, ref) => {
      expect(parseInstallSource(source)).toEqual({ type: 'git', ref, refusedByNextMajor: true });
    });

    it('leaves a remote whose host is a name from the SSH configuration as it is', () => {
      const source = 'git@work:acme/demo-app.git';
      expect(parseInstallSource(source)).toEqual({ type: 'git', ref: source });
    });

    it.each([
      ['demo-app@https://example.com/demo-app', 'demo-app@https://example.com/demo-app'],
      ['npm:demo-app@1.0.0', 'npm:demo-app@1.0.0'],
      ['npm:@acme/demo-app', 'npm:@acme/demo-app'],
      ['demo-app@file:../demo-app', 'file:../demo-app'],
      ['file:../demo-app', 'file:../demo-app'],
      ['~/demo-app', '~/demo-app'],
      ['packages/@acme/demo-app', './packages/@acme/demo-app'],
    ])('gives npm %s as %s, a form the next major version refuses', (source, ref) => {
      expect(parseInstallSource(source)).toEqual({ type: 'npm', ref, refusedByNextMajor: true });
    });

    it.each(['demo@npm:acme/demo-app', 'npm:acme/demo-app', 'npm:demo-app.tgz'])(
      'refuses %s, naming the forms it takes',
      (source) => {
        expect(() => parseInstallSource(source)).toThrow(
          `Unsupported install source "${source}". Use a package name (name or name@version), a tarball, a local path, ` +
            'github:owner/repo, or a git URL.',
        );
      },
    );

    it.each(['-x.tgz', '--prefix=/tmp/elsewhere'])('refuses %s, which npm would read as an option', (source) => {
      expect(() => parseInstallSource(source)).toThrow(`Unsupported install source "${source}".`);
    });

    it('should keep dotted npm package names as npm', () => {
      expect(parseInstallSource('.hidden-pkg').type).toBe('npm');
      expect(parseInstallSource('..pkg').type).toBe('npm');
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
