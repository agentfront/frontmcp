import 'reflect-metadata';

import { type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';

import { AppModule } from './app.module';

const port = parseInt(process.env['PORT'] ?? '3170', 10);

// The JSON body limit of Nest's Express body parser, on Fastify too
const NEST_BODY_LIMIT_BYTES = 100 * 1024;

const NEST_LOG_LEVELS: LogLevel[] = ['error', 'warn'];

async function main() {
  const app =
    process.env['NEST_PLATFORM'] === 'fastify'
      ? await NestFactory.create(AppModule, new FastifyAdapter({ bodyLimit: NEST_BODY_LIMIT_BYTES }), {
          logger: NEST_LOG_LEVELS,
        })
      : await NestFactory.create(AppModule, { logger: NEST_LOG_LEVELS });
  // app.close() on SIGTERM without exiting (tsx relays the signal twice): the process ends once nothing is left open
  let closing: Promise<void> | undefined;
  process.on('SIGTERM', () => {
    closing ??= app.close();
  });
  process.once('beforeExit', () => console.log('[demo-e2e-nestjs] closed with nothing left open'));
  await app.listen(port);
}

void main();
