/**
 * resolveConfig() tests — issue #400.
 *
 * Covers:
 *   - explicit --config path
 *   - FRONTMCP_CONFIG env var
 *   - upward walk from cwd
 *   - env overlay composition (shared ⊕ <mode> ⊕ cli) with precedence
 *   - mode → env-overlay-key mapping
 *   - no-config-found graceful fallback
 */

import * as os from 'os';
import * as path from 'path';

import { chmod, mkdir, mkdtemp, stat, symlink, writeFile } from '@frontmcp/utils';

import { resolveConfig } from '../frontmcp-config.resolve';
import { ACCOUNT_FILES } from '../private-group';

/** The module itself, whose functions a test can replace. */
const childProcess = jest.requireActual<typeof import('node:child_process')>('node:child_process');

async function makeTempProject(filename: string, contents: string, subdir = ''): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-resolve-'));
  const target = subdir ? path.join(root, subdir) : root;
  if (subdir) await mkdir(target, { recursive: true });
  await writeFile(path.join(target, filename), contents);
  return root;
}

const MINIMAL_CONFIG_JSON = JSON.stringify({
  name: 'demo',
  deployments: [{ target: 'node' }],
  transport: { default: 'http', http: { port: 4321 } },
  env: {
    shared: { SHARED_KEY: 'shared_value' },
    dev: { DEV_KEY: 'dev_value' },
    test: { TEST_KEY: 'test_value' },
    ship: { SHIP_KEY: 'ship_value' },
  },
});

describe('resolveConfig (issue #400)', () => {
  describe('file resolution', () => {
    it('returns no config when none is present and no path is given', async () => {
      const empty = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-resolve-empty-'));
      const result = await resolveConfig({ cwd: empty, mode: 'dev' });
      expect(result.config).toBeUndefined();
      expect(result.configDir).toBeUndefined();
      expect(result.configPath).toBeUndefined();
    });

    it('loads explicit --config path', async () => {
      const root = await makeTempProject('custom.config.json', MINIMAL_CONFIG_JSON);
      const result = await resolveConfig({
        cwd: '/tmp', // intentionally different from root
        mode: 'dev',
        configPath: path.join(root, 'custom.config.json'),
      });
      expect(result.config?.name).toBe('demo');
      expect(result.configPath).toContain('custom.config.json');
    });

    it("throws when --config path doesn't exist", async () => {
      await expect(resolveConfig({ cwd: '/tmp', mode: 'dev', configPath: '/nonexistent/path.json' })).rejects.toThrow(
        /Config file not found/,
      );
    });

    it('reads FRONTMCP_CONFIG env var when no explicit path', async () => {
      const root = await makeTempProject('env.config.json', MINIMAL_CONFIG_JSON);
      const result = await resolveConfig({
        cwd: '/tmp',
        mode: 'dev',
        env: { FRONTMCP_CONFIG: path.join(root, 'env.config.json') },
      });
      expect(result.config?.name).toBe('demo');
    });

    it('explicit --config beats FRONTMCP_CONFIG env', async () => {
      const explicitRoot = await makeTempProject(
        'explicit.config.json',
        JSON.stringify({ name: 'explicit', deployments: [{ target: 'node' }] }),
      );
      const envRoot = await makeTempProject(
        'env.config.json',
        JSON.stringify({ name: 'from-env', deployments: [{ target: 'node' }] }),
      );
      const result = await resolveConfig({
        cwd: '/tmp',
        mode: 'dev',
        configPath: path.join(explicitRoot, 'explicit.config.json'),
        env: { FRONTMCP_CONFIG: path.join(envRoot, 'env.config.json') },
      });
      expect(result.config?.name).toBe('explicit');
    });

    it('walks upward from a nested cwd to find the parent config', async () => {
      // Place config at root, run from apps/a/b/c — upward walk should hit it.
      const root = await makeTempProject('frontmcp.config.json', MINIMAL_CONFIG_JSON);
      const nestedCwd = path.join(root, 'apps', 'a', 'b', 'c');
      await mkdir(nestedCwd, { recursive: true });
      const result = await resolveConfig({ cwd: nestedCwd, mode: 'dev' });
      expect(result.config?.name).toBe('demo');
      expect(result.configDir).toBe(root);
    });

    describe('a config another user owns', () => {
      const ownUid = process.getuid?.();
      const asAnotherUser = ownUid === undefined || ownUid === 0 ? it.skip : it;

      afterEach(() => jest.restoreAllMocks());

      asAnotherUser('is not loaded from a parent folder, with a message naming it and --config', async () => {
        const root = await makeTempProject(
          'frontmcp.config.js',
          'module.exports = { name: "planted", deployments: [{ target: "node" }] };',
        );
        const nestedCwd = path.join(root, 'project');
        await mkdir(nestedCwd, { recursive: true });
        jest.spyOn(process, 'getuid').mockReturnValue((ownUid as number) + 1);

        await expect(resolveConfig({ cwd: nestedCwd, mode: 'dev' })).rejects.toThrow(
          `Pass --config ${path.join(root, 'frontmcp.config.js')} to use it anyway`,
        );
      });

      asAnotherUser('is loaded from the folder the command runs in', async () => {
        const root = await makeTempProject('frontmcp.config.json', MINIMAL_CONFIG_JSON);
        jest.spyOn(process, 'getuid').mockReturnValue((ownUid as number) + 1);

        const result = await resolveConfig({ cwd: root, mode: 'dev' });

        expect(result.config?.name).toBe('demo');
      });
    });

    describe('a config in a parent folder', () => {
      const onPosix = process.getuid ? it : it.skip;
      let root: string;
      let nestedCwd: string;
      let config: string;

      beforeEach(async () => {
        root = await makeTempProject('frontmcp.config.json', MINIMAL_CONFIG_JSON);
        nestedCwd = path.join(root, 'project');
        config = path.join(root, 'frontmcp.config.json');
        await mkdir(nestedCwd, { recursive: true });
        if (process.getgid) await withMembers('me,ops');
      });

      const systemFiles = { ...ACCOUNT_FILES };
      /** Account files in which the group of the config has these members. */
      const withMembers = async (members: string) => {
        const { uid, gid } = await stat(config);
        const accounts = await makeTempProject('passwd', `me:x:${uid}:${gid}::/home/me:/bin/sh\n`);
        await writeFile(path.join(accounts, 'group'), `me:x:${gid}:${members}\n`);
        Object.assign(ACCOUNT_FILES, { passwd: path.join(accounts, 'passwd'), group: path.join(accounts, 'group') });
        jest.spyOn(process, 'getgid').mockReturnValue(gid);
      };
      afterEach(() => {
        jest.restoreAllMocks();
        Object.assign(ACCOUNT_FILES, systemFiles);
      });

      const resolveNested = () => resolveConfig({ cwd: nestedCwd, mode: 'dev', env: {} });

      onPosix('is loaded when only its owner can write to the file and its folder', async () => {
        await chmod(root, 0o755);
        await chmod(config, 0o644);

        await expect(resolveNested()).resolves.toMatchObject({ configDir: root, config: { name: 'demo' } });
      });

      onPosix('is not loaded when the group or others can write to its folder, with the folder named', async () => {
        for (const mode of [0o775, 0o757, 0o1777]) {
          await chmod(root, mode);

          await expect(resolveNested()).rejects.toThrow(/the group or others can write to the folder .*chmod go-w/);
        }
        await expect(resolveNested()).rejects.toThrow(`Pass --config ${config} to use it anyway`);
      });

      onPosix('is not loaded when the group or others can write to the file', async () => {
        await chmod(config, 0o664);

        await expect(resolveNested()).rejects.toThrow('the group or others can write to it (chmod go-w');
      });

      describe('of a user with a private group', () => {
        const { execFileSync } = childProcess;
        /** What `getfacl`, which Linux is asked with, says of each file; macOS is asked with the real `ls`. */
        const withLists = (list: string) =>
          jest
            .spyOn(childProcess, 'execFileSync')
            .mockImplementation(((tool: string, args: string[], options: object) =>
              tool === '/bin/ls'
                ? execFileSync(tool, args, options)
                : `${list}\n\n`.repeat(args.filter((arg) => arg.startsWith('/')).length)) as never);
        const systemPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
        beforeEach(() => withLists('user::rwx\ngroup::rwx\nother::r-x'));
        afterEach(() => Object.defineProperty(process, 'platform', systemPlatform));

        onPosix(
          'is not loaded on Linux when an access control list names another user, or cannot be read',
          async () => {
            Object.defineProperty(process, 'platform', { ...systemPlatform, value: 'linux' });
            await withMembers('');
            await chmod(root, 0o775);
            await expect(resolveNested()).resolves.toMatchObject({ configDir: root });

            withLists('user::rwx\nuser:1001:rwx\ngroup::r-x\nmask::rwx\nother::r-x');
            await expect(resolveNested()).rejects.toThrow('the group or others can write to the folder');
            withLists('').mockImplementation(() => {
              throw new Error('spawn getfacl ENOENT');
            });
            await expect(resolveNested()).rejects.toThrow('the group or others can write to the folder');
          },
        );

        onPosix('names getfacl and the package acl when the lists could not be read, and only then', async () => {
          Object.defineProperty(process, 'platform', { ...systemPlatform, value: 'linux' });
          await withMembers('');
          await chmod(root, 0o775);
          const messageOf = async () => String(await resolveNested().catch((error: Error) => error.message));

          withLists('user::rwx\nuser:1001:rwx\ngroup::r-x\nmask::rwx\nother::r-x');
          expect(await messageOf()).toContain(`write to the folder ${root} (chmod go-w takes that away)`);

          withLists('').mockImplementation(() => {
            throw new Error('spawn getfacl ENOENT');
          });
          const message = await messageOf();
          expect(message).toContain(
            `write to the folder ${root} (chmod go-w takes that away; the access of a private group is accepted where ` +
              '/usr/bin/getfacl of the package acl names nobody else, but it gave no answer)',
          );
          expect(message).toContain(`Pass --config ${config}`);

          await chmod(root, 0o757);
          expect(await messageOf()).toContain(`write to the folder ${root} (chmod go-w takes that away)`);
        });

        onPosix('is loaded with the modes of a umask of 002', async () => {
          await withMembers('');
          await chmod(root, 0o775);
          await chmod(config, 0o664);

          await expect(resolveNested()).resolves.toMatchObject({ configDir: root });
        });

        onPosix('is not loaded with them when the group has another member', async () => {
          await withMembers('me,ops');
          await chmod(root, 0o775);

          await expect(resolveNested()).rejects.toThrow('the group or others can write to the folder');
        });

        onPosix('is loaded by root in a folder of that user', async () => {
          await withMembers('');
          jest.spyOn(process, 'getuid').mockReturnValue(0);
          await chmod(root, 0o775);

          await expect(resolveNested()).resolves.toMatchObject({ configDir: root });
        });
      });

      onPosix('is not loaded from a folder with every mode, and the message does not name chmod', async () => {
        await chmod(root, 0o777);

        await expect(resolveNested()).rejects.toThrow(`write to the folder ${root}, as on a disk`);
      });

      onPosix('is not loaded when it is a symbolic link', async () => {
        const linked = path.join(root, 'frontmcp.config.js');
        await symlink(config, linked);

        await expect(resolveNested()).rejects.toThrow(`Found ${linked} in a parent folder`);
        await expect(resolveNested()).rejects.toThrow('it is a symbolic link');
      });

      onPosix('is loaded from such a folder when --config names it, or the command runs there', async () => {
        await chmod(root, 0o777);

        const named = await resolveConfig({ cwd: nestedCwd, mode: 'dev', configPath: config, env: {} });
        const there = await resolveConfig({ cwd: root, mode: 'dev', env: {} });

        expect(named.config?.name).toBe('demo');
        expect(there.config?.name).toBe('demo');
      });
    });
  });

  describe('env overlay composition', () => {
    let root: string;
    beforeAll(async () => {
      root = await makeTempProject('frontmcp.config.json', MINIMAL_CONFIG_JSON);
    });

    it("applies shared ⊕ dev for mode='dev'", async () => {
      const result = await resolveConfig({ cwd: root, mode: 'dev', env: {} });
      expect(result.effectiveEnv['SHARED_KEY']).toBe('shared_value');
      expect(result.effectiveEnv['DEV_KEY']).toBe('dev_value');
      expect(result.effectiveEnv['TEST_KEY']).toBeUndefined();
      expect(result.effectiveEnv['SHIP_KEY']).toBeUndefined();
    });

    it("applies shared ⊕ test for mode='test'", async () => {
      const result = await resolveConfig({ cwd: root, mode: 'test', env: {} });
      expect(result.effectiveEnv['SHARED_KEY']).toBe('shared_value');
      expect(result.effectiveEnv['TEST_KEY']).toBe('test_value');
      expect(result.effectiveEnv['DEV_KEY']).toBeUndefined();
    });

    it("applies shared ⊕ ship for mode='pm:start'", async () => {
      const result = await resolveConfig({ cwd: root, mode: 'pm:start', env: {} });
      expect(result.effectiveEnv['SHARED_KEY']).toBe('shared_value');
      expect(result.effectiveEnv['SHIP_KEY']).toBe('ship_value');
    });

    it("applies only shared for mode='build:cli' (no mode-specific overlay)", async () => {
      const result = await resolveConfig({ cwd: root, mode: 'build:cli', env: {} });
      expect(result.effectiveEnv['SHARED_KEY']).toBe('shared_value');
      expect(result.effectiveEnv['DEV_KEY']).toBeUndefined();
      expect(result.effectiveEnv['TEST_KEY']).toBeUndefined();
      expect(result.effectiveEnv['SHIP_KEY']).toBeUndefined();
    });

    it('starts from process.env and lets the config overlay override', async () => {
      const result = await resolveConfig({
        cwd: root,
        mode: 'dev',
        env: { PRESERVED: 'from_process', SHARED_KEY: 'from_process_too' },
      });
      expect(result.effectiveEnv['PRESERVED']).toBe('from_process');
      // Config overlay wins over process.env for keys it owns
      expect(result.effectiveEnv['SHARED_KEY']).toBe('shared_value');
    });

    it('lets cliOptions.env beat both process.env and config overlays', async () => {
      const result = await resolveConfig({
        cwd: root,
        mode: 'dev',
        env: { SHARED_KEY: 'from_env' },
        cliOptions: { env: { SHARED_KEY: 'from_cli' } },
      });
      expect(result.effectiveEnv['SHARED_KEY']).toBe('from_cli');
    });
  });
});
