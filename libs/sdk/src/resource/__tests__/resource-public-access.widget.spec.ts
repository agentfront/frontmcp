/**
 * A tool's widget (`ui://`) follows its tool's place in `publicAccess.tools`, by the rule `tools/call` uses: a bare
 * name more than one app's tool has lists none of them, a full name lists its tool.
 */
import type { ScopeEntry } from '../../common';
import { enforceResourcePublicAccess } from '../resource-public-access';

const tool = (app: string, name: string) => ({ name, fullName: `${app}.${name}`, metadata: {} });

function scopeWith(tools: string[], toolsInScope = [tool('desk', 'search'), tool('billing', 'search')]) {
  return {
    auth: { options: { publicAccess: { tools, prompts: [] } } },
    tools: { getTools: () => toolsInScope },
    toolUI: { widgetToolName: () => 'search', ownerNameOf: () => undefined },
    logger: { warn: jest.fn() },
    publicAccessGuard: undefined,
  } as unknown as ScopeEntry;
}

const readWidget = (scope: ScopeEntry, authInfo: unknown = {}) =>
  enforceResourcePublicAccess(scope, {
    uri: 'ui://widget/search.html',
    resource: undefined,
    ctx: { authInfo },
    partition: undefined,
  });

describe('enforceResourcePublicAccess for a tool widget', () => {
  it("refuses the widget when the tool's bare name is shared by another app", async () => {
    await expect(readWidget(scopeWith(['search']))).rejects.toThrow('not available to anonymous callers');
  });

  it('lets in the widget of a tool listed by its full name, or by a bare name only one app has', async () => {
    await expect(readWidget(scopeWith(['desk.search']))).resolves.toBeUndefined();
    await expect(readWidget(scopeWith(['search'], [tool('desk', 'search')]))).resolves.toBeUndefined();
  });

  it('leaves a signed-in caller the widget', async () => {
    await expect(readWidget(scopeWith(['search']), { user: { sub: 'user-1' } })).resolves.toBeUndefined();
  });
});
