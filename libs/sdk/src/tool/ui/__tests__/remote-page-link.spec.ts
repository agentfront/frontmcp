/** The page a remote tool names: kept while its own server answers the address, left out when something else does. */
import 'reflect-metadata';

import type { ScopeEntry, ToolEntry } from '../../../common';
import { markRemoteContext } from '../../../resource/resource-precedence';
import { listedToolMeta } from '../remote-page-link';

const PAGE = 'ui://report/page';
const ONE = 'https://one.example.com/mcp';

function entryOf(server: string | undefined, metadata: object = {}) {
  class EntryContext {}
  if (server) markRemoteContext(EntryContext, server);
  return { fullName: 'one:report', metadata, record: { provide: EntryContext } } as unknown as ToolEntry;
}

/** A server that answers the page from `pageServer`, itself when that is undefined, and nobody when it is null. */
function scopeWith(pageServer: string | undefined | null, widgets: string[] = []) {
  const logger = { warn: jest.fn() };
  const found = pageServer === null ? undefined : { instance: entryOf(pageServer) };
  const scope = {
    logger,
    toolUI: { hasWidget: (uri: string) => widgets.includes(uri) },
    resources: { findResourceForUri: () => found },
  };
  return { scope: scope as unknown as ScopeEntry, logger };
}

describe('listedToolMeta', () => {
  const _meta = { ui: { resourceUri: PAGE, visibility: ['app'] }, 'ui/resourceUri': PAGE, other: 1 };

  it.each([
    ['its own server answers it', ONE],
    ['nobody answers it', null],
  ])('keeps the address when %s', (_label, pageServer) => {
    const { scope, logger } = scopeWith(pageServer);

    expect(listedToolMeta(entryOf(ONE, { _meta }), scope)).toEqual(_meta);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['another remote server', 'https://two.example.com/mcp', []],
    ['a resource of this server', undefined, []],
    ['a widget of this server', ONE, [PAGE]],
  ])('leaves the address out when %s answers it, and says so once', (_label, pageServer, widgets) => {
    const { scope, logger } = scopeWith(pageServer, widgets);
    const tool = entryOf(ONE, { _meta });

    expect(listedToolMeta(tool, scope)).toEqual({ ui: { visibility: ['app'] }, other: 1 });
    listedToolMeta(tool, scope);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`"one:report" is listed without its page "${PAGE}"`),
    );
  });

  it('adds no empty ui field', () => {
    const { scope } = scopeWith('https://two.example.com/mcp');

    expect(listedToolMeta(entryOf(ONE, { _meta: { 'openai/outputTemplate': PAGE } }), scope)).toBeUndefined();
  });

  it("keeps the _meta of the server's own tool", () => {
    const { scope } = scopeWith('https://two.example.com/mcp');

    expect(listedToolMeta(entryOf(undefined, { _meta }), scope)).toEqual(_meta);
  });
});
