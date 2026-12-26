// file: libs/sdk/src/hooks/provider-class-hooks.ts

import { isClass, ProviderKind, tokenName } from '@frontmcp/di';

import { type ProviderRecord } from '../common';
import { hooksOfClass, isSameHookPoint } from '../common/decorators/class-hooks';
import { InvalidHookFlowError } from '../errors/mcp.error';
import { builtFrom } from '../provider/borrow-providers';
import { isStoreNotOpened } from '../provider/store.provider';
import { hookLabel } from './entry-class-hooks';

/** The class whose hooks a provider promises: the one it names to build, else the one it is provided under. */
function promisedClassOf(provider: ProviderRecord): Function | undefined {
  const cls: unknown = provider.kind === ProviderKind.CLASS ? provider.useClass : provider.provide;
  return isClass(cls) ? cls : undefined;
}

function classOf(instance: unknown): Function | undefined {
  const cls: unknown = typeof instance === 'object' && instance !== null ? instance.constructor : undefined;
  return typeof cls === 'function' ? cls : undefined;
}

/**
 * The class the hooks of a provider are taken from when the server starts, in a build as in a server that serves: that
 * of the instance it `gave`, or the one it promises where the instance comes later, with each run (`refuseUnknownHooks`)
 * or, in a build, with the store it does not open. An instance without a hook the provider promises is refused: the hook
 * would be ignored without a word. A host that wants none of them names another class (`useClass`).
 */
export function hookClassOf(provider: ProviderRecord, gave?: { readonly instance: unknown }): Function | undefined {
  const promised = promisedClassOf(builtFrom(provider));
  if (!gave || isStoreNotOpened(gave.instance)) return promised;
  const cls = classOf(gave.instance);
  if (!promised || cls === promised) return cls;
  const found = cls ? hooksOfClass(cls) : [];
  const missing = hooksOfClass(promised).filter((hook) => !found.some((other) => isSameHookPoint(other, hook)));
  if (missing.length === 0) return cls;
  throw new InvalidHookFlowError(
    `The provider "${tokenName(provider.provide)}" declares hooks that would never run: ` +
      `${missing.map(hookLabel).join(', ')}. Its value, factory or static with() gave no instance of the class ` +
      `"${promised.name}". To replace the class by one without these hooks, name that one with useClass.`,
  );
}

/** The classes whose instances {@link refuseUnknownHooks} found to have no hook it does not know. */
const knownInstanceClasses = new WeakMap<ProviderRecord, WeakSet<Function>>();

/**
 * Refuses an instance a CONTEXT-scoped provider built when its class has hooks the provider does not promise: the class
 * is known only now, and the hooks a flow runs are registered at startup ({@link hookClassOf}).
 */
export function refuseUnknownHooks(provider: ProviderRecord, instance: unknown): void {
  const cls = classOf(instance);
  const promised = promisedClassOf(provider);
  if (!cls || cls === promised) return;
  const known = knownInstanceClasses.get(provider) ?? new WeakSet<Function>();
  if (known.has(cls)) return;
  const registered = promised ? hooksOfClass(promised) : [];
  const unknown = hooksOfClass(cls).filter((hook) => !registered.includes(hook));
  if (unknown.length > 0) {
    throw new InvalidHookFlowError(
      `The class "${cls.name}" declares hooks that would never run: ${unknown.map(hookLabel).join(', ')}. The factory ` +
        `or static with() of a CONTEXT-scoped provider builds it, so its hooks are not known when the server starts. ` +
        `Give the provider the class: { provide: ${cls.name}, useFactory }.`,
    );
  }
  knownInstanceClasses.set(provider, known.add(cls));
}
