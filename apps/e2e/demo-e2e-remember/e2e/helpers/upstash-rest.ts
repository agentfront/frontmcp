/**
 * The Upstash REST API in front of a real Redis, enough for `@upstash/redis`: a command is a JSON array POSTed to `/`,
 * and a batch to `/pipeline`. Scripts run in Redis, so the Remember store's Lua runs as Upstash would run it. Every
 * command is recorded, `failWhen` makes the commands it matches fail as Upstash reports an error, and `holdWhen` keeps
 * the first command it matches unanswered, as a server that stopped mid-write would.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import Redis from 'ioredis';

type Command = Array<string | number>;
type Reply = { result?: unknown; error?: string };

export interface UpstashRest {
  url: string;
  token: string;
  /** Every command run, as sent, its name lowercased. */
  commands: string[][];
  /** Fails each later command `matches` returns true for. */
  failWhen(matches: (command: string[]) => boolean): void;
  /** Leaves the next command `matches` returns true for unrun until `release()`; `held` resolves once it arrived. */
  holdWhen(matches: (command: string[]) => boolean): { held: Promise<void>; release: () => void };
  /** Reads Redis directly. */
  redis: Redis;
  stop(): Promise<void>;
}

export async function startUpstashRest(redisUrl: string): Promise<UpstashRest> {
  const redis = new Redis(redisUrl);
  const token = 'e2e-upstash-token';
  const commands: string[][] = [];
  let fails: (command: string[]) => boolean = () => false;
  let hold: ((command: string[]) => Promise<void> | undefined) | undefined;

  const run = async (raw: Command): Promise<Reply> => {
    const command = raw.map(String);
    command[0] = command[0].toLowerCase();
    commands.push(command);
    if (fails(command)) return { error: `ERR injected failure of ${command[0]}` };
    await hold?.(command);
    try {
      return { result: await redis.call(command[0], ...command.slice(1)) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };

  const server: Server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const body = JSON.parse(await readBody(request)) as Command | Command[];
    const base64 = request.headers['upstash-encoding'] === 'base64';
    const encode = (reply: Reply): Reply => (base64 ? { ...reply, result: toBase64(reply.result) } : reply);
    if (request.url === '/pipeline' || request.url === '/multi-exec') {
      const replies: Reply[] = [];
      for (const command of body as Command[]) replies.push(encode(await run(command)));
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(replies));
      return;
    }
    const reply = encode(await run(body as Command));
    response.writeHead(reply.error ? 400 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    commands,
    failWhen: (matches) => {
      fails = matches;
    },
    holdWhen: (matches) => {
      let arrived: () => void = () => undefined;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (arrived = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      hold = (command) => {
        if (!matches(command)) return undefined;
        hold = undefined;
        arrived();
        return released;
      };
      return { held, release };
    },
    redis,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    },
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function toBase64(result: unknown): unknown {
  if (typeof result === 'string') return result === 'OK' ? result : Buffer.from(result, 'utf8').toString('base64');
  return Array.isArray(result) ? result.map(toBase64) : result;
}
