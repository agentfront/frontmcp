import { lazyZ, internalZ as z } from '@frontmcp/lazy-zod';
import type {
  CloudflareD1AdapterOptions,
  CloudflareDurableObjectAdapterOptions,
  SqliteAdapterOptions,
  StorageConfig,
} from '@frontmcp/utils';

import { redisOptionsSchema, sqliteOptionsSchema } from '../types';

/** The option that holds the settings of each `type`. */
const BLOCK_OF_TYPE = {
  redis: 'redis',
  sqlite: 'sqlite',
  'cloudflare-d1': 'cloudflareD1',
  'cloudflare-durable-object': 'cloudflareDurableObject',
} as const;

type SharedStoreType = keyof typeof BLOCK_OF_TYPE;

const SHARED_STORE_TYPES = Object.keys(BLOCK_OF_TYPE) as [SharedStoreType, ...SharedStoreType[]];

/** The part of a store option that names a store of a Cloudflare Worker: both compare and set a value in one step. */
export interface CloudflareStoreOptions {
  /**
   * `'cloudflare-d1'` or `'cloudflare-durable-object'` keeps the store on that binding of the Worker. `'redis'` and
   * `'sqlite'` may be named too, beside the `redis` or `sqlite` block that already says so.
   */
  type?: SharedStoreType;
  /** The D1 database of `type: 'cloudflare-d1'`. @default { binding: 'FRONTMCP_DB', table: 'frontmcp_kv' } */
  cloudflareD1?: CloudflareD1AdapterOptions;
  /** The Durable Object of `type: 'cloudflare-durable-object'`. @default { binding: 'FRONTMCP_STORE' } */
  cloudflareDurableObject?: CloudflareDurableObjectAdapterOptions;
}

interface SharedStoreBlocks extends CloudflareStoreOptions {
  redis?: unknown;
  sqlite?: unknown;
}

type SharedStorageConfig = StorageConfig & { type: Exclude<SharedStoreType, 'redis'> };

/** The storage of a store on SQLite, D1 or a Durable Object; undefined for one on Redis, or that names none. */
export function sharedStorageOf(
  store: CloudflareStoreOptions & { sqlite?: SqliteAdapterOptions },
): SharedStorageConfig | undefined {
  const { type, sqlite, cloudflareD1, cloudflareDurableObject } = store;
  if (type === 'cloudflare-d1') return { type, cloudflareD1 };
  if (type === 'cloudflare-durable-object') return { type, cloudflareDurableObject };
  return sqlite && { type: 'sqlite', sqlite };
}

/** Refuses a key an option does not know, by name, with the ones it has. */
function strictOption<Shape extends z.ZodRawShape>(option: string, shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `${option} has no key "${issue.keys.join('", "')}". Its keys are ${Object.keys(shape).join(', ')}`
        : undefined,
  });
}

const bindingSchema = z.string().min(1).optional();

function boundObjectSchema<Bound extends object>() {
  return z.custom<Bound>((value) => typeof value === 'object' && value !== null).optional();
}

const sharedStoreShape = () => ({
  type: z
    .enum(SHARED_STORE_TYPES, {
      error: ({ input }) =>
        input === 'cloudflare-kv'
          ? "Cloudflare KV has no compare-and-set, which this store needs. Use 'cloudflare-d1' or 'cloudflare-durable-object'"
          : `must be one of '${SHARED_STORE_TYPES.join("', '")}'`,
    })
    .optional(),
  redis: redisOptionsSchema.optional(),
  sqlite: sqliteOptionsSchema.extend({ path: z.string().min(1) }).optional(),
  cloudflareD1: strictOption('cloudflareD1', {
    database: boundObjectSchema<NonNullable<CloudflareD1AdapterOptions['database']>>(),
    binding: bindingSchema,
    table: z.string().min(1).optional(),
    keyPrefix: z.string().optional(),
  }).optional(),
  cloudflareDurableObject: strictOption('cloudflareDurableObject', {
    namespace: boundObjectSchema<NonNullable<CloudflareDurableObjectAdapterOptions['namespace']>>(),
    binding: bindingSchema,
    name: z.string().min(1).optional(),
  }).optional(),
  keyPrefix: z.string().optional(),
});

/** Why the blocks of a store do not name one store, if so. */
function storeConflict(option: string, store: SharedStoreBlocks): string | undefined {
  if (store.redis && store.sqlite) return `${option} takes redis or sqlite, not both`;
  const { type } = store;
  for (const [blockType, block] of Object.entries(BLOCK_OF_TYPE)) {
    if (!store[block] || blockType === type) continue;
    if (type) return `${option}.type is '${type}', so ${option} takes no ${block}`;
    if (block !== 'redis' && block !== 'sqlite') return `${option}.${block} needs ${option}.type: '${blockType}'`;
  }
  if ((type === 'redis' || type === 'sqlite') && !store[type])
    return `${option}.type '${type}' needs ${option}.${type}`;
  return undefined;
}

/** Why the store was refused: the field of its object that is wrong, or the values it takes. */
function storeError(option: string, kept: string) {
  return (issue: {
    code?: string;
    input?: unknown;
    errors?: Array<Array<{ path: PropertyKey[]; message: string }>>;
  }) => {
    if (issue.code !== 'invalid_union') return undefined;
    if ((issue.input as { type?: unknown } | null | undefined)?.type === 'memory') {
      return `${option}.type takes no 'memory'. To keep ${kept} in memory, write store: false`;
    }
    const nested = issue.errors?.flat().find((error) => error.path.length > 0);
    if (nested) return `${option}.${nested.path.map(String).join('.')}: ${nested.message}`;
    return (
      `${option} must be false (${kept} kept in memory) or an object with redis or sqlite, or on Cloudflare Workers ` +
      "with type: 'cloudflare-d1' or 'cloudflare-durable-object'"
    );
  };
}

/** A store option that names one shared store; `option` is its name in the errors. A key it does not know is refused. */
export function sharedStoreSchema(option: string) {
  return lazyZ(() =>
    strictOption(option, sharedStoreShape()).refine((store) => !storeConflict(option, store), {
      error: ({ input }) => storeConflict(option, input as SharedStoreBlocks),
    }),
  );
}

/** {@link sharedStoreSchema}, or `false` to keep `kept` in memory. */
export function sharedStoreOrMemorySchema(option: string, kept: string) {
  return z.union([z.literal(false), sharedStoreSchema(option)], { error: storeError(option, kept) });
}
