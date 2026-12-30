import { FrontMcpInstance, LogLevel, LogTransport, LogTransportInterface, type LogRecord } from '../../index';

type DirectConfig = Parameters<typeof FrontMcpInstance.createDirect>[0];

/** Starts a server and keeps the warnings it logs; `config` is a server config without `info` and `logging`. */
export async function serveWithWarnings(config: object) {
  const warnings: string[] = [];

  @LogTransport({ name: 'KeptWarnings', description: 'Keeps the warnings a server logs' })
  class KeptWarnings extends LogTransportInterface {
    log(record: LogRecord): void {
      if (record.level === LogLevel.Warn) warnings.push(record.message);
    }
  }

  const server = await FrontMcpInstance.createDirect({
    info: { name: 'logged-warnings', version: '1.0.0' },
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [KeptWarnings] },
    ...config,
  } as DirectConfig);
  return { server, warnings };
}
