/**
 * A plugin module imported again in the same process (a hot reload) declares its context extension with a new class
 * or `Symbol()` token. The extension's property resolves the new token, and still resolves the old one for a server
 * that runs on the module it imported first.
 */
import 'reflect-metadata';

import { type Token } from '@frontmcp/di';

import { ExecutionContextBase } from '../../common/interfaces/execution-context.interface';
import { ContextExtensionNotAvailableError } from '../../errors';
import { installContextExtensions } from '../context-extension';

/** A context whose `get()` resolves the given tokens only, as one server's providers do. */
function contextResolving(values: ReadonlyMap<Token<unknown>, unknown>): Record<string, unknown> {
  const context = Object.create(ExecutionContextBase.prototype) as Record<string, unknown>;
  context['get'] = (token: Token<unknown>) => {
    if (!values.has(token)) throw new Error(`${String(token)} is not registered`);
    return values.get(token);
  };
  return context;
}

describe('a context extension installed again with a new token', () => {
  const firstImport = Symbol('NotesAccessor');
  const secondImport = Symbol('NotesAccessor');

  beforeAll(() => {
    installContextExtensions('notes', [{ property: 'reloadedNotes', token: firstImport }]);
    installContextExtensions('notes', [{ property: 'reloadedNotes', token: secondImport }]);
  });

  afterAll(() => {
    delete (ExecutionContextBase.prototype as unknown as Record<string, unknown>)['reloadedNotes'];
  });

  it('resolves the new token', () => {
    const context = contextResolving(new Map([[secondImport, 'notes of the reloaded module']]));

    expect(context['reloadedNotes']).toBe('notes of the reloaded module');
  });

  it('still resolves the token installed first, for a server on the first import', () => {
    const context = contextResolving(new Map([[firstImport, 'notes of the first module']]));

    expect(context['reloadedNotes']).toBe('notes of the first module');
  });

  it('throws ContextExtensionNotAvailableError when neither is registered', () => {
    const context = contextResolving(new Map());

    expect(() => context['reloadedNotes']).toThrow(ContextExtensionNotAvailableError);
  });
});
