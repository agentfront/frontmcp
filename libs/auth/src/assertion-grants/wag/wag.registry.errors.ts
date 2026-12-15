/**
 * The one message of every refused registry entry, an overlap with another entry included.
 * @experimental
 */
export const WAG_REGISTRY_INVALID_ENTRY_MESSAGE =
  'The registry entry was not accepted: check its fields, keys and match against the registry rules';

/**
 * A registry entry the rules refuse. The message is the same for every refusal; `problems` names those of the
 * caller's own input, never a conflict with another entry.
 * @experimental
 */
export class RegistryValidationError extends Error {
  constructor(readonly problems: readonly string[] = []) {
    super(WAG_REGISTRY_INVALID_ENTRY_MESSAGE);
    this.name = 'RegistryValidationError';
  }
}

/**
 * A registry write that conflicts with the stored state: a taken or removed id, an unknown entry, a lost race.
 * @experimental
 */
export class RegistryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryConflictError';
  }
}

/**
 * A registry call the caller may not make.
 * @experimental
 */
export class RegistryForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryForbiddenError';
  }
}
