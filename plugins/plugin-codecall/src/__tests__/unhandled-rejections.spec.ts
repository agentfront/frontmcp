// file: plugins/plugin-codecall/src/__tests__/unhandled-rejections.spec.ts
//
// The plugin starts on `node-vm` only in a process that goes on after a promise nobody handles.

import { tmpdir } from 'node:os';

import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import CodeCallConfig, { CodeCallVmRuntimeUnavailableError } from '../providers/code-call.config';
import { unhandledRejectionsMode } from '../providers/unhandled-rejections';

describe('unhandledRejectionsMode', () => {
  it.each([
    [['--unhandled-rejections=strict'], '', 'strict'],
    [['--enable-source-maps', '--unhandled-rejections', 'strict'], '', 'strict'],
    [['--unhandled_rejections=warn'], '', 'warn'],
    [[], '--unhandled-rejections=strict', 'strict'],
    [[], '--no-warnings  --unhandled-rejections none', 'none'],
    [[], '--require "/a folder/setup.js" "--unhandled-rejections=strict"', 'strict'],
  ])('reads %j with NODE_OPTIONS=%j as %s', (execArgv, nodeOptions, mode) => {
    expect(unhandledRejectionsMode(execArgv, nodeOptions)).toBe(mode);
  });

  it.each([
    ['--title="worker --unhandled-rejections=strict"', undefined],
    ['"--title=worker --unhandled-rejections=strict" --unhandled-rejections=warn', 'warn'],
    [String.raw`--title="a \" --unhandled-rejections=strict"`, undefined],
    [String.raw`"--unhandled\-rejections=strict"`, 'strict'],
    [String.raw`--title=a\" --unhandled-rejections=strict"`, undefined],
    ['--unhandled-rejections="strict"', 'strict'],
    ['--unhandled-"rejections=str"ict', 'strict'],
    ['--unhandled-rejections "strict"', 'strict'],
  ])('splits NODE_OPTIONS=%s into arguments as Node does: %s', (nodeOptions, mode) => {
    expect(unhandledRejectionsMode([], nodeOptions)).toBe(mode);
  });

  it('takes the last value, and the command line over NODE_OPTIONS, as Node does', () => {
    expect(unhandledRejectionsMode(['--unhandled-rejections=strict', '--unhandled-rejections=throw'], '')).toBe(
      'throw',
    );
    expect(unhandledRejectionsMode(['--unhandled-rejections=throw'], '--unhandled-rejections=strict')).toBe('throw');
  });

  describe('with a Node configuration file', () => {
    let folder: string;
    const fileWith = async (content: string) => {
      const file = `${folder}/node.config.json`;
      await writeFile(file, content);
      return file;
    };
    const STRICT = JSON.stringify({ nodeOptions: { 'unhandled-rejections': 'strict' } });

    beforeEach(async () => {
      folder = await mkdtemp(`${tmpdir()}/node-config-`);
    });
    afterEach(() => rm(folder, { recursive: true, force: true }));

    it('reads the file the command line names, under both of its flags', async () => {
      const file = await fileWith(STRICT);
      expect(unhandledRejectionsMode([`--experimental-config-file=${file}`], '')).toBe('strict');

      const started = process.cwd();
      process.chdir(folder);
      try {
        expect(unhandledRejectionsMode(['--experimental-default-config-file'], '')).toBe('strict');
      } finally {
        process.chdir(started);
      }
    });

    it('reads the file whichever way `execArgv` names it, as the versions of Node do', async () => {
      const file = await fileWith(STRICT);
      expect(unhandledRejectionsMode(['--experimental-config-file', file, '--no-warnings'], '')).toBe('strict');
      // Node 24.24 and later name it so
      expect(unhandledRejectionsMode([`--config-file=${file}`], '')).toBe('strict');
      expect(unhandledRejectionsMode(['--config-file', file], '')).toBe('strict');
      // Node reads no file under this spelling
      expect(unhandledRejectionsMode([`--experimental_config_file=${file}`], '')).toBeUndefined();
    });

    it('takes a file that is named over the default one, in any order', async () => {
      await fileWith(STRICT);
      const named = `${folder}/custom.json`;
      await writeFile(named, JSON.stringify({ nodeOptions: { 'unhandled-rejections': 'warn' } }));
      const byDefault = '--experimental-default-config-file';
      const started = process.cwd();
      process.chdir(folder);
      try {
        for (const args of [
          [`--experimental-config-file=${named}`, byDefault],
          [byDefault, `--experimental-config-file=${named}`],
          ['--experimental-config-file', named, byDefault],
          [byDefault, '--experimental-config-file', named],
          ['--config-file=node.config.json', `--experimental-config-file=${named}`],
        ]) {
          expect({ args, mode: unhandledRejectionsMode(args, '') }).toEqual({ args, mode: 'warn' });
        }
      } finally {
        process.chdir(started);
      }
    });

    it('takes the command line and NODE_OPTIONS over the file', async () => {
      const file = await fileWith(STRICT);
      const named = `--experimental-config-file=${file}`;
      expect(unhandledRejectionsMode([named, '--unhandled-rejections=throw'], '')).toBe('throw');
      expect(unhandledRejectionsMode([named], '--unhandled-rejections=warn')).toBe('warn');
    });

    it('is undefined for a file without the mode, one that is no JSON and one that is gone', async () => {
      for (const content of ['{}', 'null', '{ "nodeOptions": {} }', 'not json']) {
        const file = await fileWith(content);
        expect(unhandledRejectionsMode([`--experimental-config-file=${file}`], '')).toBeUndefined();
      }
      expect(unhandledRejectionsMode([`--experimental-config-file=${folder}/gone.json`], '')).toBeUndefined();
    });
  });

  it('is undefined without the flag', () => {
    expect(unhandledRejectionsMode([], '')).toBeUndefined();
    expect(unhandledRejectionsMode(['--trace-warnings'], '--max-old-space-size=4096')).toBeUndefined();
  });
});

describe('CodeCallConfig in a process with --unhandled-rejections', () => {
  const nodeOptions = process.env['NODE_OPTIONS'];
  const inMode = (mode: string, options?: ConstructorParameters<typeof CodeCallConfig>[0]) => {
    process.env['NODE_OPTIONS'] = `--unhandled-rejections=${mode}`;
    return new CodeCallConfig(options);
  };

  afterEach(() => {
    if (nodeOptions === undefined) delete process.env['NODE_OPTIONS'];
    else process.env['NODE_OPTIONS'] = nodeOptions;
  });

  it.each([undefined, { vm: { preset: 'secure' as const, runtime: 'node-vm' as const } }])(
    'refuses node-vm in strict, naming the flag and what to set instead, with %j',
    (options) => {
      let refusal: unknown;
      try {
        inMode('strict', options);
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(CodeCallVmRuntimeUnavailableError);
      expect(refusal).toMatchObject({
        code: 'CODECALL_VM_RUNTIME_UNAVAILABLE',
        message: expect.stringMatching(/--unhandled-rejections=strict.*NODE_OPTIONS.*vm\.runtime: 'interpreter'/),
      });
    },
  );

  it('starts the interpreter in strict', () => {
    const config = inMode('strict', { vm: { preset: 'secure', runtime: 'interpreter' } });
    expect(config.getAll().resolvedVm.runtime).toBe('interpreter');
  });

  it.each(['throw', 'warn', 'none', 'warn-with-error-code'])('starts node-vm in %s', (mode) => {
    expect(inMode(mode).getAll().resolvedVm.runtime).toBe('node-vm');
  });
});
