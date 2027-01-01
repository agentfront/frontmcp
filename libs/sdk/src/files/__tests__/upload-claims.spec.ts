/**
 * Uploads at several instances of one server, as the isolates of a Worker are: the retry of an upload runs an unsafe
 * tool once, whichever instance gets it, and runs nothing while the store that remembers it does not answer.
 */
import 'reflect-metadata';

import { type FileInput } from '@frontmcp/protocol';
import {
  resetRuntimeContext,
  setWorkerBindings,
  type CloudflareD1Database,
  type CloudflareDurableObjectNamespace,
} from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type ScopeEntry } from '../../common/entries/scope.entry';
import { SharedClaims } from '../../storage/shared-claims';
import { fileInput } from '../file-input';
import type { FileStorage } from '../file-storage.types';
import { UploadClaims, uploadClaimsOf } from '../upload-claims';

const BYTES = new TextEncoder().encode('one invoice');
const FILE = { id: 'f1', name: 'invoice.txt', mimeType: 'text/plain', size: BYTES.byteLength };
const UPLOADS = { extensions: { 'io.modelcontextprotocol/files': { upload: {} } } };
const STORES = ['cloudflare-d1', 'cloudflare-durable-object'];

let bookings = 0;

@Tool({ name: 'book', inputSchema: { file: fileInput() } })
class BookTool extends ToolContext {
  async execute(_input: { file: FileInput }) {
    bookings += 1;
    return { bookings };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [BookTool] })
class DeskApp {}

/** An object store every instance reaches, to which the client has sent the bytes of each upload. */
const objectStore: FileStorage = {
  targets: 'url',
  createUploadTarget: async ({ key }) => ({ url: `https://files.example.com/${key}`, credentials: 'omit' }),
  readUpload: async () => ({ size: BYTES.byteLength, bytes: async () => BYTES }),
  createDownloadTarget: async () => undefined,
};

const servers: TestFetchServer[] = [];
let bindings: Record<string, unknown>;

beforeEach(() => {
  bookings = 0;
  bindings = createTestWorkerBindings();
  setWorkerBindings(bindings);
});

afterEach(async () => {
  await disposeServers(servers);
  setWorkerBindings({});
  delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
  resetRuntimeContext();
});

async function startInstance(options: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    files: { storage: objectStore },
    ...options,
  } as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

const inStore = (type: string) => ({ idempotency: { store: { type } } });

const book = async (server: TestFetchServer, requestState?: string) => {
  const params = { name: 'book', arguments: { file: FILE }, ...(requestState && { requestState }) };
  const { message } = await rpc20260728(server.handler, 'tools/call', params, { capabilities: UPLOADS });
  return message;
};

async function uploadedTo(server: TestFetchServer): Promise<string> {
  const { result } = await book(server);
  return (result as { requestState: string }).requestState;
}

describe.each(STORES)('two instances that name %s in idempotency.store', (type) => {
  it('run a tool once for the retries of one upload that reach both at the same moment', async () => {
    const instances = [await startInstance(inStore(type)), await startInstance(inStore(type))];

    for (let round = 1; round <= 5; round++) {
      const requestState = await uploadedTo(instances[0]);
      const answers = await Promise.all([...instances, ...instances].map((server) => book(server, requestState)));

      expect(answers.filter(({ error }) => error?.code === -32602)).toHaveLength(3);
      expect(bookings).toBe(round);
    }
  });

  it('run nothing while the store does not answer, and take the same retry after that', async () => {
    const instance = await startInstance(inStore(type));
    const requestState = await uploadedTo(instance);
    let isDown = true;
    const database = bindings['FRONTMCP_DB'] as CloudflareD1Database;
    const namespace = bindings['FRONTMCP_STORE'] as CloudflareDurableObjectNamespace;
    const failing = () => Promise.reject(new Error('db-7.internal does not answer'));
    setWorkerBindings({
      FRONTMCP_DB: { ...database, prepare: (sql: string) => (isDown ? { bind: failing } : database.prepare(sql)) },
      FRONTMCP_STORE: { ...namespace, get: (id: unknown) => (isDown ? { fetch: failing } : namespace.get(id)) },
    });

    const refused = await book(instance, requestState);

    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'UPLOAD_NOT_CHECKED' } });
    expect(JSON.stringify(refused)).not.toContain('db-7.internal');
    expect(bookings).toBe(0);
    isDown = false;
    expect((await book(instance, requestState)).error).toBeUndefined();
    expect(bookings).toBe(1);
  });
});

describe('a D1 database that is slow to delete expired rows', () => {
  it('does not keep the retry of an upload from running the tool', async () => {
    const database = bindings['FRONTMCP_DB'] as CloudflareD1Database;
    const neverDone = { bind: () => ({ run: () => new Promise(() => undefined) }) };
    const isDeletion = (sql: string) => sql.startsWith('DELETE FROM') && sql.includes('expires_at <= ?');
    const slow = { ...database, prepare: (sql: string) => (isDeletion(sql) ? neverDone : database.prepare(sql)) };
    setWorkerBindings({ ...bindings, FRONTMCP_DB: slow });
    const instance = await startInstance(inStore('cloudflare-d1'));

    const answer = await book(instance, await uploadedTo(instance));

    expect(answer.error).toBeUndefined();
    expect(bookings).toBe(1);
  });
});

describe('a store that fails between the two marks of an upload', () => {
  it('leaves the state to the next retry, which runs the tool', async () => {
    const instance = await startInstance(inStore('cloudflare-d1'));
    const requestState = await uploadedTo(instance);
    const originalTake = SharedClaims.prototype.take;
    const take = jest.spyOn(SharedClaims.prototype, 'take');
    take.mockImplementationOnce(originalTake).mockRejectedValueOnce(new Error('db-7.internal does not answer'));

    const refused = await book(instance, requestState);
    take.mockRestore();

    expect(refused.result).toMatchObject({ isError: true, _meta: { code: 'UPLOAD_NOT_CHECKED' } });
    expect(bookings).toBe(0);
    expect((await book(instance, requestState)).error).toBeUndefined();
    expect(bookings).toBe(1);
  });
});

describe('the marks of an upload', () => {
  const inOneHour = () => Date.now() + 3_600_000;

  function scopeOf(metadata: Record<string, unknown>) {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const scope = {
      id: 'root',
      logger,
      metadata: { info: { name: 'desk', version: '1.0.0' }, ...metadata },
      auth: { options: { mode: 'public' } },
      onDispose: jest.fn(),
    } as unknown as ScopeEntry;
    return { scope, logger };
  }

  it.each([
    ['jobs.store', { jobs: { enabled: false, store: { type: 'cloudflare-d1' } } }, /^mcp:jobs:upload:consumed:/],
    ['events.store', { events: { store: { type: 'cloudflare-d1' } } }, /^mcp:events:upload:consumed:/],
  ])('are hashes in the D1 database %s names, which another instance reads', async (_option, metadata, prefix) => {
    const marks = [0, 1].map(() => uploadClaimsOf(scopeOf(metadata).scope));

    expect(await marks[0].take('consumed', 'state-of-ada', inOneHour())).toBe(true);
    expect(await marks[1].take('consumed', 'state-of-ada', inOneHour())).toBe(false);
    expect(await marks[1].take('counted', 'state-of-ada', inOneHour())).toBe(true);

    const database = bindings['FRONTMCP_DB'] as CloudflareD1Database;
    const { results } = await database.prepare('SELECT key FROM frontmcp_kv').all<{ key: string }>();
    expect(results.map(({ key }) => key)).toContainEqual(expect.stringMatching(prefix));
    expect(JSON.stringify(results)).not.toContain('state-of-ada');
  });

  it('are kept until an instance whose clock is a minute behind refuses the state', async () => {
    const take = jest.fn(async () => true);
    const claims = new UploadClaims({ error: jest.fn() }, { take } as never);

    await claims.take('consumed', 'state-of-ada', inOneHour());

    expect(take).toHaveBeenCalledWith(expect.stringMatching(/^consumed:[0-9a-f]{64}$/), 3_660);
  });

  it('are kept by each instance without a store, which the log says where a server takes uploads', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
    const { scope, logger } = scopeOf({});

    const claims = uploadClaimsOf(scope);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('File uploads: the server has no store its instances share'),
    );
    expect(await claims.take('consumed', 'state-of-ada', inOneHour())).toBe(true);
    expect(await claims.take('consumed', 'state-of-ada', inOneHour())).toBe(false);
  });
});

describe('a distributed server that starts', () => {
  beforeEach(() => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
    resetRuntimeContext();
  });

  it('takes uploads with a store its instances share', async () => {
    await expect(startInstance(inStore('cloudflare-d1'))).resolves.toBeDefined();
  });

  it('stops when it takes uploads without one, unless each instance may remember its own', async () => {
    await expect(startInstance({})).rejects.toThrow('File uploads: the server has no store its instances share');
    await expect(startInstance({ idempotency: { allowPerInstanceReplay: true } })).resolves.toBeDefined();
  });

  it('needs none when it takes nothing that counts once', async () => {
    await expect(startInstance({ files: { storage: objectStore, upload: false } })).resolves.toBeDefined();
  });
});

describe('a server that starts', () => {
  it('stops when the Worker lacks the binding of the store', async () => {
    setWorkerBindings({});

    await expect(startInstance({ jobs: { enabled: false, store: { type: 'cloudflare-d1' } } })).rejects.toThrow(
      'jobs.store.type is \'cloudflare-d1\', but the Worker has no binding "FRONTMCP_DB"',
    );
  });

  it('asks for no store when it takes no uploads', async () => {
    setWorkerBindings({});

    const server = await startInstance({
      files: { storage: objectStore, upload: false },
      jobs: { enabled: false, store: { type: 'cloudflare-d1' } },
    });

    expect((await book(server)).result).toMatchObject({ isError: true, _meta: { code: 'FILES_NOT_ACCEPTED' } });
  });
});
