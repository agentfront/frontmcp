import type { ToolEntry } from '../../entries/tool.entry';
import { lookupTool, type ToolLookupScope } from '../tool-lookup.utils';

const toolNamed = (name: string, owner = 'shop', aliases?: string[]) =>
  ({ name, fullName: `${owner}:${name}`, metadata: { name, aliases } }) as unknown as ToolEntry;

const scopeOf = (tools: ToolEntry[], remoteTools: ToolEntry[] = []) => {
  const app = { isRemote: true, tools: { getTools: () => remoteTools } };
  const providers = { getRegistries: () => [{ getApps: () => [app] }] };
  return { tools: { getTools: () => tools }, providers } as unknown as ToolLookupScope;
};

describe('lookupTool', () => {
  const underscored = toolNamed('close_order');
  const hyphenated = toolNamed('close-order');

  it('finds the tool of the exact name before one whose name differs in - and _', () => {
    const scope = scopeOf([underscored, hyphenated]);

    expect(lookupTool(scope, 'close-order')).toBe(hyphenated);
    expect(lookupTool(scope, 'close_order')).toBe(underscored);
    expect(lookupTool(scope, 'shop:close-order')).toBe(hyphenated);
    expect(lookupTool(scope, 'shop.close-order')).toBe(hyphenated);
  });

  it('finds the exact name in a remote app before the other spelling in the scope', () => {
    expect(lookupTool(scopeOf([underscored], [hyphenated]), 'close-order')).toBe(hyphenated);
  });

  it('finds the other spelling when no tool has the exact name', () => {
    expect(lookupTool(scopeOf([underscored]), 'close-order')).toBe(underscored);
  });

  it('finds an alias first', () => {
    const renamed = toolNamed('finish', 'shop', ['close-order']);

    expect(lookupTool(scopeOf([hyphenated, renamed]), 'close-order')).toBe(renamed);
  });
});
