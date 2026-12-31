import 'reflect-metadata';

import { ProviderScope, tokenName, type Token } from '@frontmcp/di';

import {
  FRONTMCP_LOGGER,
  FrontMcpLogger,
  loggingOptionsSchema,
  type LoggingConfigType,
  type LogTransportInterface,
  type LogTransportType,
} from '../common';
import { InvalidRegistryKindError, RegistryDependencyNotRegisteredError } from '../errors';
import { FrontMcpConfig } from '../front-mcp/front-mcp.tokens';
import { outlasts } from '../provider/provider.lifecycle';
import type ProviderRegistry from '../provider/provider.registry';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { ConsoleLogTransportInstance } from './instances/instance.console-logger';
import { LoggerInstance, type GetTransports } from './instances/instance.logger';
import { LoggerKind, type LoggerRecord } from './logger.types';
import { loggerDiscoveryDeps, normalizeLogger } from './logger.utils';

/** How long a stopping server waits for its log lines to be written, within the 10 seconds of a shutdown signal. */
const TRANSPORT_CLOSE_TIMEOUT_MS = 3_000;

export default class LoggerRegistry extends RegistryAbstract<LogTransportInterface, LoggerRecord, LogTransportType[]> {
  config: LoggingConfigType;

  constructor(globalProviders: ProviderRegistry) {
    const { logging } = globalProviders.get(FrontMcpConfig);
    const loggingConfig = logging ?? loggingOptionsSchema.parse({});
    const { transports, ...config } = loggingConfig;
    const list: LogTransportType[] = [...(transports ?? [])];
    if (config.enableConsole) {
      list.push(ConsoleLogTransportInstance);
    }

    super('LoggerRegistry', globalProviders, list, false);

    this.config = config;
    this.buildGraph();
    this.ready = this.initialize();
  }

  protected buildGraph() {
    for (const token of this.tokens) {
      const rec = this.defs.get(token)!;
      const deps = loggerDiscoveryDeps(rec).slice(1);
      for (const d of deps) {
        if (!this.providers.get(d)) {
          throw new RegistryDependencyNotRegisteredError('Logger', tokenName(token), tokenName(d));
        }
        this.graph.get(token)!.add(d);
      }
    }
  }

  protected override buildMap(list: LogTransportType[]): RegistryBuildMapResult<LoggerRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, LoggerRecord>();
    const graph = new Map<Token, Set<Token>>();

    for (const raw of list) {
      const rec = normalizeLogger(raw);
      const provide = rec.provide;
      tokens.add(provide);
      defs.set(provide, rec);
      graph.set(provide, new Set());
    }

    return {
      tokens,
      defs,
      graph,
    };
  }

  protected async initialize(): Promise<void> {
    for (const token of this.tokens) {
      const rec = this.defs.get(token)!;
      const deps = this.graph.get(token)!;

      const depsTokens = [...deps];
      const depsInstances = await Promise.all(depsTokens.map((t) => this.providers.resolveBootstrapDep(t)));

      let app: LogTransportInterface;
      if (rec.kind === LoggerKind.CLASS_TOKEN) {
        const LocalAppClass = rec.provide;
        app = new LocalAppClass(this.config, ...depsInstances);
      } else {
        throw new InvalidRegistryKindError('logger', (rec as { kind?: string }).kind);
      }

      this.instances.set(token, app);
    }
    this.bindLogger();
  }

  private readonly closers: Array<() => Promise<void>> = [];

  /** The mutable transports array — shared by all loggers via getTransports closure. */
  private _transports: LogTransportInterface[] = [];

  protected bindLogger() {
    const consoleTransport = this.instances.get(ConsoleLogTransportInstance) as ConsoleLogTransportInstance;
    this._transports = [...this.instances.values()];
    const transports = this._transports;
    const getTransports: GetTransports = () => {
      return { consoleTransport, transports };
    };
    const logger = new LoggerInstance(this.config, getTransports);

    this.providers.injectProvider({
      provide: FrontMcpLogger,
      value: logger,
      metadata: {
        id: 'frontmcp-logger',
        name: 'FrontMcpLogger',
        scope: ProviderScope.GLOBAL,
        description: 'Logger instance that transport logs to all registered transporters.',
      },
    });
    this.providers.injectProvider({
      provide: FRONTMCP_LOGGER,
      value: logger,
      metadata: {
        id: 'frontmcp-logger-token',
        name: 'FRONTMCP_LOGGER',
        scope: ProviderScope.GLOBAL,
        description: 'The same logger, under a token every copy of @frontmcp/sdk resolves.',
      },
    });

    // Inject self so scope/plugins can add transports post-initialization
    this.providers.injectProvider({
      provide: LoggerRegistry,
      value: this,
      metadata: {
        id: 'frontmcp-logger-registry',
        name: 'LoggerRegistry',
        scope: ProviderScope.GLOBAL,
        description: 'Logger registry for post-init transport injection.',
      },
    });
  }

  /**
   * Add a transport to the logger pipeline after initialization.
   *
   * The transport will receive all future log records. Existing child loggers
   * created via logger.child() will also receive logs through this transport
   * because they share the same getTransports closure.
   *
   * Used by the observability system to inject StructuredLogTransport
   * after plugin initialization.
   *
   * @param close - Writes out what the transport holds; it runs once, when the server has stopped
   */
  addTransport(transport: LogTransportInterface, close?: () => Promise<void>): void {
    this._transports.push(transport);
    if (close) this.closers.push(close);
  }

  /** Let the added transports write out what they hold, for at most {@link TRANSPORT_CLOSE_TIMEOUT_MS}. */
  async close(): Promise<void> {
    const closers = this.closers.splice(0);
    await outlasts(() => Promise.allSettled(closers.map((close) => close())), TRANSPORT_CLOSE_TIMEOUT_MS);
  }

  /**
   * Remove the built-in ConsoleLogTransportInstance.
   *
   * Called when observability structured logging replaces it with a
   * ConsoleSink that provides human-readable output with trace context.
   * Prevents double console output.
   */
  removeConsoleTransport(): void {
    const idx = this._transports.findIndex((t) => t instanceof ConsoleLogTransportInstance);
    if (idx !== -1) {
      this._transports.splice(idx, 1);
    }
  }
}
