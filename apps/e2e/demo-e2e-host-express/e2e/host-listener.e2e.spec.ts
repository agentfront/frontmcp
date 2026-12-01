// A start of the listener both HTTP hosts share settles when stop() cancels it, and never touches a newer start.
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import * as utils from '@frontmcp/utils';

import { SocketPermissionError } from '../../../../libs/sdk/src/errors/transport.errors';
import { HttpListener } from '../../../../libs/sdk/src/server/adapters/host-adapter.shared';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, chmod: jest.fn(actual.chmod) };
});

const actualChmod = jest.requireActual<typeof utils>('@frontmcp/utils').chmod;
const chmodMock = utils.chmod as jest.MockedFunction<typeof utils.chmod>;
const posixIt = process.platform === 'win32' ? it.skip : it;
const serverOf = (listener: HttpListener): http.Server | undefined =>
  (listener as unknown as { server?: http.Server }).server;

describe('HttpListener', () => {
  let directory: string;
  let socketPath: string;
  let listener: HttpListener;
  let log: jest.SpyInstance;

  beforeEach(async () => {
    directory = await utils.mkdtemp(path.join(os.tmpdir(), 'fmcp-'));
    socketPath = path.join(directory, 's.sock');
    listener = new HttpListener(() => http.createServer(), 'test');
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await listener.close(0);
    log.mockRestore();
    chmodMock.mockImplementation(actualChmod);
    await utils.rm(directory, { recursive: true, force: true });
  });

  it('settles a TCP start that close() cancels during the bind', async () => {
    const onBound = jest.fn();

    const started = listener.listen(0, '127.0.0.1', onBound);
    await listener.close(0);

    await expect(started).resolves.toBe(false);
    expect(onBound).not.toHaveBeenCalled();
  });

  posixIt('never opens a Unix socket for a start that close() cancels during its checks', async () => {
    const onBound = jest.fn();

    const started = listener.listen(socketPath, undefined, onBound);
    await listener.close(0);

    await expect(started).resolves.toBe(false);
    expect(onBound).not.toHaveBeenCalled();
    expect(await utils.fileExists(socketPath)).toBe(false);
  });

  posixIt('closes only its own server when the socket mode check fails after a newer start', async () => {
    let failChmod: (error: Error) => void = () => undefined;
    const chmodCalled = new Promise<void>((resolveCalled) => {
      chmodMock.mockImplementationOnce(() => {
        resolveCalled();
        return new Promise<void>((_resolve, reject) => {
          failChmod = reject;
        });
      });
    });

    const first = listener.listen(socketPath, undefined, () => undefined);
    await chmodCalled;
    await listener.close(0);
    await expect(listener.listen(0, '127.0.0.1', () => undefined)).resolves.toBe(true);
    failChmod(Object.assign(new Error('EPERM'), { code: 'EPERM' }));

    await expect(first).rejects.toBeInstanceOf(SocketPermissionError);
    expect(serverOf(listener)?.listening).toBe(true);
  });
});
