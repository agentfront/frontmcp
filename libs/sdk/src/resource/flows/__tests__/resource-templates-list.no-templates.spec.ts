/**
 * A `resources/templates/list` that finds no templates is the usual case, not a problem: it logs no warning.
 */
import 'reflect-metadata';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Resource,
  ResourceContext,
  type LogRecord,
} from '../../../common';
import type { Scope } from '../../../scope';

const records: LogRecord[] = [];

@LogTransport({ name: 'TemplatesRecordingTransport', description: 'Keeps every record for the test' })
class RecordingTransport extends LogTransportInterface {
  log(rec: LogRecord): void {
    records.push(rec);
  }
}

@Resource({ name: 'readme', uri: 'docs://readme', mimeType: 'text/plain' })
class ReadmeResource extends ResourceContext {
  async execute() {
    return 'read me';
  }
}

@App({ id: 'docs', name: 'Docs', resources: [ReadmeResource] })
class DocsApp {}

describe('resources/templates/list without templates', () => {
  it('lists none, without a warning', async () => {
    const server = await createTestFetchServer({
      info: { name: 'no-templates', version: '1.0.0' },
      apps: [DocsApp],
      logging: { level: LogLevel.Verbose, enableConsole: false, transports: [RecordingTransport] },
    });
    const scope = server.instance.getScopes()[0] as Scope;
    records.length = 0;

    const result = await scope.runFlow('resources:list-resource-templates', {
      request: { method: 'resources/templates/list', params: {} },
      ctx: {},
    });

    expect(result).toEqual(expect.objectContaining({ resourceTemplates: [] }));
    expect(records.some((rec) => rec.message.includes('no resource templates found'))).toBe(true);
    expect(records.filter((rec) => rec.level === LogLevel.Warn)).toEqual([]);
  });
});
