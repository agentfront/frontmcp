import { internalZ as z } from '@frontmcp/lazy-zod';
import { sha256Hex, type SqliteAdapterOptions } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common';
import { type RawZodShape } from '../../common/types/common.types';
import {
  type InboxLinks,
  type PersistentQuestionsOptionsInterface,
  type PersistentQuestionsStorage,
} from '../../common/types/options/elicitation';
import { hasSqliteDriver, SQLITE_ON_EDGE_REMEDY } from '../../storage/sqlite-on-edge';
import { notePlainQuestions } from '../store/plain-questions.warning';
import { createQuestionStore, resolveQuestionStorage, type QuestionStoreResult } from './question-store.factory';
import { InvalidQuestionStoreError } from './question.errors';
import { type QuestionStore } from './question.store';

/** @default 24 hours */
export const DEFAULT_QUESTION_TTL_MS = 86_400_000;

const persistentQuestionsOptionsSchema = z
  .object(
    {
      ttlMs: z
        .number({ message: 'ttlMs must be a number of milliseconds' })
        .int('ttlMs must be a whole number of milliseconds')
        .positive('ttlMs must be greater than 0')
        .optional(),
      storage: z
        .object({
          type: z.enum(['memory', 'redis', 'sqlite'], {
            message: "storage.type must be 'memory', 'redis' or 'sqlite'",
          }),
        })
        .passthrough()
        .optional(),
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
 * Why an edge runtime cannot keep questions. `upstash` and `vercel-kv` would reach it over HTTP, but they have no atomic
 * compare-and-set (`setIfEquals`), which answering and handing over a question needs.
 */
const NOT_ON_EDGE_RUNTIME =
  'it is not available on an edge runtime: a question must outlive the isolate that asked it, and none of its stores ' +
  "runs there ('redis' needs a TCP connection, 'sqlite' a local file, and 'memory' ends with the isolate). Run the " +
  "server on Node.js to keep questions, turn elicitation.persistent off, or name a 'sqlite' store in " +
  `elicitation.persistent.storage and give it a SQLite driver: ${SQLITE_ON_EDGE_REMEDY}`;

/**
 * `elicitation.persistent`, checked for where the server runs: a mistake fails the boot, and so does an edge runtime,
 * unless the questions name a SQLite store and a driver set with `useSqliteDriver()` can open it.
 */
export function persistentQuestionsSettings(
  persistent: unknown,
  onEdgeRuntime: boolean,
): PersistentQuestionsOptionsInterface {
  const settings = parsePersistentQuestionsOptions(persistent);
  const opensOnEdge = settings.storage?.type === 'sqlite' && hasSqliteDriver();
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
  if (redis && (redis as { provider?: unknown }).provider !== 'vercel-kv') return option;
  return server.sqlite ? 'sqlite' : 'the default questions.sqlite file';
}

/** A scope's persistent questions: the store, a question's default TTL, and where inbox links go. */
export interface PersistentQuestions {
  store: QuestionStore;
  ttlMs: number;
  type: QuestionStoreResult['type'];
  inboxLinks: InboxLinks;
  /** For a session held here, a check of whether it has since been ended through another instance. */
  sessionEndCheck?: (sessionId: string) => (() => Promise<boolean>) | undefined;
}

/** Open the store `elicitation.persistent` asks for, keyed apart from other servers on it; undefined while it is off. */
export async function openPersistentQuestions(options: {
  persistent: unknown;
  /** `info.name`: servers of another name that share the storage do not share its questions. */
  serverName?: string;
  redis?: unknown;
  sqlite?: SqliteAdapterOptions;
  /** Whether the server runs on an edge runtime, where no store of a question runs. */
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
  const keyPrefix = `mcp:questions:${sha256Hex(`server:${serverName}`).slice(0, 16)}:`;
  const { store, type, encrypted } = await createQuestionStore({ storage, keyPrefix, logger });
  // The default file is refused unless only the server's own user can read it
  const isDefaultFile = storage.type === 'sqlite' && !settings.storage && !options.sqlite;
  const isPlainFile = storage.type === 'sqlite' && !isDefaultFile && !storage.sqlite?.encryption;
  if (storage.type === 'redis' || isPlainFile) notePlainQuestions(storage.type, logger);
  logger.info('Persistent questions are on', { type, encrypted });
  return {
    store,
    type,
    ttlMs: settings.ttlMs ?? DEFAULT_QUESTION_TTL_MS,
    inboxLinks: settings.inboxLinks ?? 'terminal',
  };
}
