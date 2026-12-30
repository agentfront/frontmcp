import { internalZ as z } from '@frontmcp/lazy-zod';
import { isProduction, type SqliteAdapterOptions } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common';
import { sharedStoreSchema } from '../../common/metadata/shared-store.metadata';
import { type RawZodShape } from '../../common/types/common.types';
import {
  type InboxLinks,
  type PersistentQuestionsOptionsInterface,
  type PersistentQuestionsStorage,
} from '../../common/types/options/elicitation';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { CLOUDFLARE_STORAGE, isCloudflareStorage } from '../../storage/cloudflare-storage';
import { hasSqliteDriver, SQLITE_ON_EDGE_REMEDY } from '../../storage/sqlite-on-edge';
import { isElicitationEncryptionAvailable } from '../store/elicitation-encryption';
import { encryptsItself, isOwnerOnlySqlite } from '../store/sqlite-privacy';
import { storeKeepsPlainRecords, storeNeedsSecret } from '../store/store-secret.messages';
import { createQuestionStore, resolveQuestionStorage, type QuestionStoreResult } from './question-store.factory';
import { InvalidQuestionStoreError } from './question.errors';
import { type QuestionStore } from './question.store';

/** @default 24 hours */
export const DEFAULT_QUESTION_TTL_MS = 86_400_000;

const cloudflareStorageSchema = sharedStoreSchema('storage');

/** What keeps two servers of one name apart in a Cloudflare store, where the `keyPrefix` beside `type` is not read. */
const KEY_SPACE_OPTION = {
  'cloudflare-d1': 'storage.cloudflareD1.keyPrefix',
  'cloudflare-durable-object': 'storage.cloudflareDurableObject.name',
};

/** What `createStorage()` takes for a question's store; a Cloudflare store has the options every shared store has. */
const questionsStorageSchema = z
  .object({
    type: z.enum(['memory', 'redis', 'sqlite', ...CLOUDFLARE_STORAGE], {
      message: "storage.type must be 'memory', 'redis', 'sqlite', 'cloudflare-d1' or 'cloudflare-durable-object'",
    }),
  })
  .passthrough()
  .superRefine((storage, context) => {
    if (!isCloudflareStorage(storage.type)) return;
    if (storage['keyPrefix'] !== undefined) {
      const message = `storage.keyPrefix is not read with type '${storage.type}': set ${KEY_SPACE_OPTION[storage.type]}`;
      context.addIssue({ code: 'custom', path: ['keyPrefix'], message });
    }
    for (const { path, message } of cloudflareStorageSchema.safeParse(storage).error?.issues ?? []) {
      const text = path.length > 0 ? `storage.${path.join('.')}: ${message}` : message.replace(', keyPrefix', '');
      context.addIssue({ code: 'custom', path, message: text });
    }
  });

const persistentQuestionsOptionsSchema = z
  .object(
    {
      ttlMs: z
        .number({ message: 'ttlMs must be a number of milliseconds' })
        .int('ttlMs must be a whole number of milliseconds')
        .positive('ttlMs must be greater than 0')
        .optional(),
      storage: questionsStorageSchema.optional(),
      inboxLinks: z
        .enum(['terminal', 'stderr', 'off'], { message: "inboxLinks must be 'terminal', 'stderr' or 'off'" })
        .optional(),
    } satisfies RawZodShape<PersistentQuestionsOptionsInterface>,
    {
      error: (issue) => (issue.code === 'invalid_type' ? 'it must be true, false or an object of settings' : undefined),
    },
  )
  .strict();

/** `elicitation.persistent`, checked: `true` is the defaults; a mistake fails the boot. */
export function parsePersistentQuestionsOptions(persistent: unknown): PersistentQuestionsOptionsInterface {
  const parsed = persistentQuestionsOptionsSchema.safeParse(persistent === true ? {} : persistent);
  if (!parsed.success) {
    throw new InvalidQuestionStoreError(parsed.error.issues.map((issue) => issue.message).join('; '));
  }
  return { ...parsed.data, storage: parsed.data.storage as PersistentQuestionsStorage | undefined };
}

/**
 * Why an edge runtime does not keep questions in the store they have. `upstash` and `cloudflare-kv` are no way out: they
 * have no atomic compare-and-set (`setIfEquals`), which answering and handing over a question needs.
 */
const NOT_ON_EDGE_RUNTIME =
  'it is not available on an edge runtime without a store that outlives the isolate that asked: ' +
  "'redis' needs a TCP connection, 'sqlite' a local file, and 'memory' ends with the isolate. On Cloudflare Workers, set " +
  "elicitation.persistent.storage to { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }. A 'sqlite' " +
  `store works with a SQLite driver: ${SQLITE_ON_EDGE_REMEDY} Otherwise run the server on Node.js, or turn ` +
  'elicitation.persistent off';

/**
 * `elicitation.persistent`, checked for where the server runs: a mistake fails the boot, and so does an edge runtime,
 * unless the questions name a Cloudflare store, or a SQLite store that a driver set with `useSqliteDriver()` can open.
 */
export function persistentQuestionsSettings(
  persistent: unknown,
  onEdgeRuntime: boolean,
): PersistentQuestionsOptionsInterface {
  const settings = parsePersistentQuestionsOptions(persistent);
  const type = settings.storage?.type;
  const opensOnEdge = isCloudflareStorage(type) || (type === 'sqlite' && hasSqliteDriver());
  if (onEdgeRuntime && !opensOnEdge) throw new InvalidQuestionStoreError(NOT_ON_EDGE_RUNTIME);
  return settings;
}

/**
 * The option whose Redis or SQLite the questions would open, as `resolveQuestionStorage` picks it, or their default
 * SQLite file: a browser opens none of them.
 */
export function questionsServerStore(
  storage: PersistentQuestionsStorage | undefined,
  server: { redis?: unknown; sqlite?: unknown; elicitation?: { redis?: unknown } },
): string | undefined {
  if (storage) return storage.type === 'memory' ? undefined : 'elicitation.persistent.storage';
  const elicitationRedis = server.elicitation?.redis;
  const [option, redis] = elicitationRedis ? ['elicitation.redis', elicitationRedis] : ['redis', server.redis];
  if (redis && (redis as { provider?: unknown }).provider !== 'upstash') return option;
  return server.sqlite ? 'sqlite' : 'the default questions.sqlite file';
}

/** A scope's persistent questions: the store, a question's default TTL, and where inbox links go. */
export interface PersistentQuestions {
  store: QuestionStore;
  ttlMs: number;
  type: QuestionStoreResult['type'];
  /** The Cloudflare store the questions are in, which keeps the sign-ins to their inbox too. */
  cloudflareStorage?: PersistentQuestionsStorage;
  inboxLinks: InboxLinks;
  /** For a session held here, a check of whether it has since been ended through another instance. */
  sessionEndCheck?: (sessionId: string) => (() => Promise<boolean>) | undefined;
}

/** In production a store others can reach needs a secret: who can write to it could else answer, or sign in, as anyone. */
function checkStoreSecret(type: PersistentQuestionsStorage['type'], logger: FrontMcpLogger): void {
  if (isElicitationEncryptionAvailable()) return;
  const records = 'questions, answers and sign-ins';
  if (isProduction()) throw new InvalidQuestionStoreError(storeNeedsSecret(type, records));
  logger.warn(`elicitation.persistent: ${storeKeepsPlainRecords(type, records)}`);
}

/** Open the store `elicitation.persistent` asks for, keyed apart from other servers on it; undefined while it is off. */
export async function openPersistentQuestions(options: {
  persistent: unknown;
  /** `info.name`: servers of another name that share the storage do not share its questions. */
  serverName?: string;
  redis?: unknown;
  sqlite?: SqliteAdapterOptions;
  /** Whether the server runs on an edge runtime, where only some stores of a question run. */
  onEdgeRuntime?: boolean;
  logger: FrontMcpLogger;
}): Promise<PersistentQuestions | undefined> {
  const { persistent, serverName = '', logger } = options;
  if (!persistent) return undefined;
  const settings = persistentQuestionsSettings(persistent, options.onEdgeRuntime ?? false);
  const storage = await resolveQuestionStorage({
    storage: settings.storage,
    redis: options.redis,
    sqlite: options.sqlite,
  });
  const { sqlite } = storage.type === 'sqlite' ? storage : {};
  if (storage.type !== 'memory' && !sqlite) checkStoreSecret(storage.type, logger);
  const keyPrefix = `mcp:questions:${serverKeyPart(serverName)}:`;
  const { store, type, encrypted } = await createQuestionStore({ storage, keyPrefix, logger });
  const isEncrypted = encrypted || (!!sqlite && encryptsItself(sqlite));
  // The default file was refused unless only the server's own user can read it
  const isDefaultFile = !settings.storage && !options.sqlite;
  if (sqlite && !isEncrypted && !isDefaultFile && !(await isOwnerOnlySqlite(sqlite))) {
    try {
      checkStoreSecret('sqlite', logger);
    } catch (error) {
      await store.close();
      throw error;
    }
  }
  logger.info('Persistent questions are on', { type, encrypted: isEncrypted });
  return {
    store,
    type,
    ...(isCloudflareStorage(type) ? { cloudflareStorage: storage } : {}),
    ttlMs: settings.ttlMs ?? DEFAULT_QUESTION_TTL_MS,
    inboxLinks: settings.inboxLinks ?? 'terminal',
  };
}
