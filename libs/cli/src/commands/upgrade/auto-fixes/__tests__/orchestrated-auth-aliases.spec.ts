import { orchestratedAuthAliases } from '../orchestrated-auth-aliases';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/auth.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(orchestratedAuthAliases, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('orchestrated-auth-aliases automatic fix (BC2-055)', () => {
  it('renames the imported aliases and their uses', () => {
    const before = [
      "import { orchestratedLocalSchema, type OrchestratedLocalOptions } from '@frontmcp/auth';",
      "import type { OrchestratedAuthOptionsInterface } from '@frontmcp/sdk';",
      '',
      'const options: OrchestratedLocalOptions = orchestratedLocalSchema.parse(raw);',
      'function mode(config: OrchestratedAuthOptionsInterface) {',
      '  return config.mode;',
      '}',
      '',
    ].join('\n');
    const after = [
      "import { localAuthSchema, type LocalAuthOptions } from '@frontmcp/auth';",
      "import type { LocalOrRemoteAuthOptionsInterface } from '@frontmcp/sdk';",
      '',
      'const options: LocalAuthOptions = localAuthSchema.parse(raw);',
      'function mode(config: LocalOrRemoteAuthOptionsInterface) {',
      '  return config.mode;',
      '}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('keeps the local name of an aliased import and renames a re-export', () => {
    const before = [
      "import { type OrchestratedRemoteOptions as Remote } from '@frontmcp/auth';",
      "export { orchestratedRemoteSchema } from '@frontmcp/auth/schemas';",
      'let remote: Remote;',
      '',
    ].join('\n');
    const after = [
      "import { type RemoteAuthOptions as Remote } from '@frontmcp/auth';",
      "export { remoteAuthSchema } from '@frontmcp/auth/schemas';",
      'let remote: Remote;',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('keeps the local name when the file already uses the new name', () => {
    const before = [
      "import { type LocalAuthOptions, type OrchestratedLocalOptions } from '@frontmcp/auth';",
      'let local: LocalAuthOptions;',
      'let legacy: OrchestratedLocalOptions;',
      '',
    ].join('\n');
    const after = [
      "import { type LocalAuthOptions, type LocalAuthOptions as OrchestratedLocalOptions } from '@frontmcp/auth';",
      'let local: LocalAuthOptions;',
      'let legacy: OrchestratedLocalOptions;',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('keeps the names of shorthand properties and local exports it renames', () => {
    const before = [
      "import { orchestratedLocalSchema, type OrchestratedLocalOptions } from '@frontmcp/auth';",
      'export const schemas = { orchestratedLocalSchema };',
      'export type { OrchestratedLocalOptions };',
      'export { orchestratedLocalSchema as localSchema };',
      '',
    ].join('\n');
    const after = [
      "import { localAuthSchema, type LocalAuthOptions } from '@frontmcp/auth';",
      'export const schemas = { orchestratedLocalSchema: localAuthSchema };',
      'export type { LocalAuthOptions as OrchestratedLocalOptions };',
      'export { localAuthSchema as localSchema };',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('leaves a file alone that imports the names from another module', () => {
    const before = "import { OrchestratedLocalOptions } from './local';\nlet local: OrchestratedLocalOptions;\n";

    const { output, report } = transform(before);

    expect(output).toBe(before);
    expect(report.changedFiles).toEqual([]);
  });
});
