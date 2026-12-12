import { providerScopeContext } from '../provider-scope-context';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/providers.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(providerScopeContext, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('provider-scope-context automatic fix (BC2-180)', () => {
  it('rewrites ProviderScope.SESSION and ProviderScope.REQUEST to CONTEXT', () => {
    const before = [
      "import { Provider, ProviderScope } from '@frontmcp/sdk';",
      '',
      '@Provider({ name: "cart", scope: ProviderScope.SESSION })',
      'export class Cart {}',
      '',
      "@Provider({ name: 'trace', scope: ProviderScope.REQUEST })",
      'export class Trace {}',
      '',
      "@Provider({ name: 'config', scope: ProviderScope.GLOBAL })",
      'export class Config {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(
      before
        .replace('ProviderScope.SESSION', 'ProviderScope.CONTEXT')
        .replace('ProviderScope.REQUEST', 'ProviderScope.CONTEXT'),
    );
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('follows an import alias from @frontmcp/di', () => {
    const before = "import { ProviderScope as Scope } from '@frontmcp/di';\nexport const scope = Scope.SESSION;\n";

    expect(transform(before).output).toBe(
      "import { ProviderScope as Scope } from '@frontmcp/di';\nexport const scope = Scope.CONTEXT;\n",
    );
  });

  it('leaves a ProviderScope of another package and other SESSION members alone', () => {
    const before = [
      "import { ProviderScope } from './scopes';",
      "import { ApprovalScope } from '@frontmcp/plugin-approval';",
      'export const scopes = [ProviderScope.SESSION, ApprovalScope.SESSION];',
      '',
    ].join('\n');

    expect(transform(before).report.changedFiles).toEqual([]);
  });
});
