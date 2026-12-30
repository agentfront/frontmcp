// file: libs/sdk/src/hooks/provider-class-hooks.ts

import { isClass, ProviderKind, tokenName } from '@frontmcp/di';

import { type HookMetadata, type ProviderRecord } from '../common';
import { hooksOfClass, isSameHookPoint } from '../common/decorators/class-hooks';
import { InvalidHookFlowError } from '../errors/mcp.error';
import { isBorrowed } from '../provider/borrow-providers';
import { hookLabel } from './entry-class-hooks';

/** What a server does about a hook of a provider that would never run: `future.strictProviderHooks` refuses it. */
export interface ProviderHookRules {
  readonly strict: boolean;
  readonly warn: (message: string) => void;
}

const SWITCH_HINT =
  'Set future: { strictProviderHooks: true } in @FrontMcp to run the hooks of each provider that names its class, and ' +
  'to refuse a provider whose hooks cannot run; 2.0 does so by default.';

export function reportIdleHooks(problem: string, rules: ProviderHookRules): void {
  if (rules.strict) throw new InvalidHookFlowError(problem);
  rules.warn(`${problem} ${SWITCH_HINT}`);
}

export function labelsOf(hooks: readonly HookMetadata[]): string {
  return hooks.map(hookLabel).join(', ');
}

/** The class whose hooks a provider promises: the one it names to build, else the one it is provided under. */
export function promisedClassOf(provider: ProviderRecord): Function | undefined {
  const cls: unknown = provider.kind === ProviderKind.CLASS ? provider.useClass : provider.provide;
  return isClass(cls) ? cls : undefined;
}

function classOf(instance: unknown): Function | undefined {
  const cls: unknown = typeof instance === 'object' && instance !== null ? instance.constructor : undefined;
  return typeof cls === 'function' ? cls : undefined;
}

/** The hooks `provider` promises that the class of the instance it gave does not have. */
export function missingHooksOf(provider: ProviderRecord, instance: unknown): HookMetadata[] {
  const promised = promisedClassOf(provider);
  const given = classOf(instance);
  if (!promised || given === promised) return [];
  // A container keeps no record of the class it built, which `useClass` can have named
  if (given && isBorrowed(provider)) return [];
  const found = given ? hooksOfClass(given) : [];
  return hooksOfClass(promised).filter((hook) => !found.some((other) => isSameHookPoint(other, hook)));
}

/** Reports a provider whose one instance lacks hooks that its class declares. */
export function checkGivenInstance(provider: ProviderRecord, instance: unknown, rules: ProviderHookRules): void {
  const missing = missingHooksOf(provider, instance);
  if (missing.length === 0) return;
  reportIdleHooks(
    `The provider "${tokenName(provider.provide)}" declares hooks that never run: ${labelsOf(missing)}. Its value, ` +
      `factory or static with() gave no instance of the class "${promisedClassOf(provider)?.name}". To replace the ` +
      `class by one without these hooks, name that one with useClass.`,
    rules,
  );
}

/** The classes of the instances {@link checkBuiltInstance} looked at. */
const checkedClasses = new WeakMap<ProviderRecord, WeakSet<Function>>();

/** Reports an instance a CONTEXT-scoped provider built, once, when its class has hooks the provider does not name. */
export function checkBuiltInstance(provider: ProviderRecord, instance: unknown, rules: ProviderHookRules): void {
  const cls = classOf(instance);
  const promised = promisedClassOf(provider);
  if (!cls || cls === promised) return;
  const checked = checkedClasses.get(provider) ?? new WeakSet<Function>();
  if (checked.has(cls)) return;
  const registered = promised ? hooksOfClass(promised) : [];
  const unknown = hooksOfClass(cls).filter((hook) => !registered.includes(hook));
  if (unknown.length > 0) {
    reportIdleHooks(
      `The class "${cls.name}" declares hooks that never run: ${labelsOf(unknown)}. The factory or static with() of a ` +
        `CONTEXT-scoped provider builds it, so its hooks are not known when the server starts. Give the provider the ` +
        `class: { provide: ${cls.name}, useFactory }.`,
      rules,
    );
  }
  checkedClasses.set(provider, checked.add(cls));
}
