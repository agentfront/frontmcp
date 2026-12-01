import type { RequestListener } from 'node:http';

import { Module, type DynamicModule, type FactoryProvider, type ModuleMetadata } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { FrontMcpInstance, type FrontMcpConfigInput } from '@frontmcp/sdk';

import { createFrontMcpMiddleware, frontMcpPaths } from './frontmcp-middleware';

/** The Node request listener of the FrontMCP server the module mounted. */
export const FRONTMCP_REQUEST_LISTENER = Symbol('FRONTMCP_REQUEST_LISTENER');

const FRONTMCP_MODULE_OPTIONS = Symbol('FRONTMCP_MODULE_OPTIONS');

export interface FrontMcpModuleOptions {
  /** The FrontMCP config, as `@FrontMcp()` takes it. `http.entryPath` places the MCP endpoint (for example `/mcp`). */
  server: FrontMcpConfigInput;
  /** The path prefixes Nest hands to FrontMCP; by default `http.entryPath`, `/.well-known`, `/oauth` and `http.routes`. */
  paths?: string[];
}

export interface FrontMcpModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  /** Builds the options from the Nest providers in `inject`, which a FrontMCP provider can then hold with `useValue`. */
  useFactory: FactoryProvider<FrontMcpModuleOptions>['useFactory'];
  inject?: FactoryProvider['inject'];
}

/** Mounts while `NestFactory.create()` builds the providers: ahead of Nest's body parser, middleware and routes. */
async function mountFrontMcp(options: FrontMcpModuleOptions, adapterHost: HttpAdapterHost): Promise<RequestListener> {
  const { httpAdapter } = adapterHost;
  if (!httpAdapter) {
    throw new Error('FrontMcpModule serves HTTP: create the application with NestFactory.create().');
  }
  const prefixes = frontMcpPaths(options.server, options.paths);
  const listener = await FrontMcpInstance.createRequestListener(options.server);
  httpAdapter.use(createFrontMcpMiddleware(listener, prefixes));
  return listener;
}

/** Serves a FrontMCP server from the Nest application's HTTP server, on the Express or the Fastify platform. */
@Module({})
export class FrontMcpModule {
  static forRoot(options: FrontMcpModuleOptions): DynamicModule {
    return FrontMcpModule.forRootAsync({ useFactory: () => options });
  }

  static forRootAsync(options: FrontMcpModuleAsyncOptions): DynamicModule {
    return {
      module: FrontMcpModule,
      imports: options.imports,
      providers: [
        { provide: FRONTMCP_MODULE_OPTIONS, useFactory: options.useFactory, inject: options.inject },
        {
          provide: FRONTMCP_REQUEST_LISTENER,
          useFactory: mountFrontMcp,
          inject: [FRONTMCP_MODULE_OPTIONS, HttpAdapterHost],
        },
      ],
      exports: [FRONTMCP_REQUEST_LISTENER],
    };
  }
}
