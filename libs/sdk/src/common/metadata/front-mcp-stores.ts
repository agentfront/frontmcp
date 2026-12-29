/** Where a server config keeps the settings of the stores the server opens. */
const STORE_SETTINGS: ReadonlyArray<readonly [string, string?]> = [
  ['redis'],
  ['pubsub'],
  ['sqlite'],
  ['jobs', 'store'],
  ['tasks', 'redis'],
  ['tasks', 'sqlite'],
  ['transport', 'persistence'],
  ['transport', 'eventStore'],
  ['elicitation', 'redis'],
  ['throttle', 'storage'],
  ['auth', 'tokenStorage'],
  ['auth', 'secureStore'],
];

/** Those a build checks as a start does, and leaves out only then. */
const CHECKED_STORE_SETTINGS: ReadonlyArray<readonly [string, string?]> = [
  ['jobs', 'store'],
  ['idempotency', 'store'],
  ['events', 'store'],
];

/** The `type`s of a `jobs.store` whose connection may come from the environment, which a build lacks. */
const CONNECTED_JOB_STORES: readonly unknown[] = [undefined, 'redis', 'sqlite'];

type ConfigRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ConfigRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A config without its store settings: a build reads a server without them, since it opens no store. A `jobs.store`
 * with another `type` than Redis or SQLite stays, for the check: it names a Worker's binding, and no connection.
 */
export function withoutStores<Config extends object>(config: Config): Config {
  const { jobs } = config as ConfigRecord;
  const store = isRecord(jobs) ? jobs['store'] : undefined;
  const isChecked = isRecord(store) && !CONNECTED_JOB_STORES.includes(store['type']);
  return withoutSettings(config, isChecked ? STORE_SETTINGS.filter(([key]) => key !== 'jobs') : STORE_SETTINGS);
}

/** A checked config without the stores {@link withoutStores} left in it for the check. */
export function withoutCheckedStores<Config extends object>(config: Config): Config {
  return withoutSettings(config, CHECKED_STORE_SETTINGS);
}

function withoutSettings<Config extends object>(config: Config, settings: typeof STORE_SETTINGS): Config {
  const stripped = { ...config } as ConfigRecord;
  for (const [key, nested] of settings) {
    if (nested === undefined) delete stripped[key];
    else if (isRecord(stripped[key])) stripped[key] = { ...stripped[key], [nested]: undefined };
  }
  return stripped as Config;
}

/** `config` with the store settings of `source` put back as `source` gives them, unvalidated. */
export function withStoresOf<Config extends object>(config: Config, source: object): Config {
  const restored = { ...config } as ConfigRecord;
  const given = source as ConfigRecord;
  for (const [key, nested] of STORE_SETTINGS) {
    const parent = given[key];
    if (nested === undefined) {
      if (parent !== undefined) restored[key] = parent;
    } else if (isRecord(parent) && parent[nested] !== undefined && isRecord(restored[key])) {
      restored[key] = { ...restored[key], [nested]: parent[nested] };
    }
  }
  return restored as Config;
}
