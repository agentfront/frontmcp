import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { ManifestInstance, ProjectSdk } from '../../../shared/project-server';
import { runCheck } from '../check';

const loadProjectServer = jest.fn();
jest.mock('../../../shared/project-server', () => ({
  ...jest.requireActual('../../../shared/project-server'),
  loadProjectServer: (...args: unknown[]) => loadProjectServer(...args),
}));

const widgetTool = {
  metadata: { name: 'forecast', ui: { template: () => "<script>fetch('https://api.example.com')</script>" } },
};

type DeclaredTool = ReturnType<ReturnType<ManifestInstance['getScopes']>[number]['tools']['listAllInstances']>[number];

function fakeSdk(tools: unknown[], declaredTools: DeclaredTool[] = [widgetTool, widgetTool]): ProjectSdk {
  return {
    connect: jest.fn().mockResolvedValue({
      listTools: async () => tools,
      listResources: async () => ({ resources: [] }),
      listResourceTemplates: async () => ({ resourceTemplates: [] }),
      listPrompts: async () => ({ prompts: [] }),
      callTool: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    }),
    buildManifest: async () => ({ tools: [{ name: 'forecast', app: 'weather', owner: 'app:weather' }] }),
    getDecoratorConfig: () => ({ info: { name: 'Weather', version: '1.0.0' } }),
    FrontMcpInstance: {
      createForManifest: async () => ({
        getScopes: () => [{ tools: { listAllInstances: () => declaredTools }, dispose: async () => undefined }],
      }),
    },
  };
}

describe('frontmcp check', () => {
  let projectDir: string;
  let cwdSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let writeSpy: jest.SpyInstance;
  const { log, info, debug } = console;
  const noColorBefore = process.env['NO_COLOR'];

  beforeEach(() => {
    process.env['NO_COLOR'] = '1';
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-check-'));
    fs.mkdirSync(path.join(projectDir, 'src'));
    fs.writeFileSync(path.join(projectDir, 'src', 'main.ts'), 'export default {};\n');
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(projectDir);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.exitCode = undefined;
    loadProjectServer.mockResolvedValue({
      sdk: fakeSdk([
        { name: 'forecast', inputSchema: { type: 'object', properties: {} } },
        { name: 'execute_job', inputSchema: { type: 'object', properties: {} } },
      ]),
      serverConfig: {},
    });
  });

  afterEach(() => {
    Object.assign(console, { log, info, debug });
    if (noColorBefore === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = noColorBefore;
    jest.restoreAllMocks();
    fs.rmSync(projectDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  function writeConfig(check: Record<string, unknown>, env?: Record<string, unknown>): void {
    const config = { name: 'weather', deployments: [{ target: 'node' }], check, env };
    fs.writeFileSync(path.join(projectDir, 'frontmcp.config.json'), JSON.stringify(config));
  }

  it('reports the findings on the user tools and exits 1 on an error', async () => {
    const report = await runCheck({});
    expect(report.findings.map((finding) => `${finding.check} ${finding.target}`)).toEqual([
      'description tool forecast',
      'tool-annotations tool forecast',
      'ui-csp widget of tool forecast',
    ]);
    expect(report).toMatchObject({ ok: false, failOn: 'error', errors: 2, warnings: 1 });
    expect(process.exitCode).toBe(1);
    expect(loadProjectServer).toHaveBeenCalledWith(path.join(projectDir, 'src', 'main.ts'), projectDir);
    const printed = logSpy.mock.calls.map((call) => call[0]).join('\n');
    expect(printed).toContain('error   description: tool forecast has no description');
    expect(printed).toContain('fix: Set a description');
  });

  it('reads check.disable and check.failOn from frontmcp.config, and --fail-on wins', async () => {
    writeConfig({ disable: ['description', 'ui-csp', 'no-such-check'], failOn: 'warning' });
    const fromConfig = await runCheck({});
    expect(fromConfig).toMatchObject({ ok: false, failOn: 'warning', errors: 0, warnings: 1 });
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unknown check: no-such-check'));

    process.exitCode = undefined;
    const fromFlag = await runCheck({ failOn: 'error' });
    expect(fromFlag).toMatchObject({ ok: true, failOn: 'error' });
    expect(process.exitCode).toBeUndefined();
  });

  it('prints only the JSON report on stdout with --json', async () => {
    writeConfig({ disable: ['ui-csp'] });
    await runCheck({ json: true });
    expect(logSpy).not.toHaveBeenCalled();
    const printed = JSON.parse(String(writeSpy.mock.calls[0][0]));
    expect(printed).toMatchObject({ ok: false, failOn: 'error', errors: 1, warnings: 1 });
    expect(printed.findings[0]).toEqual({
      check: 'description',
      severity: 'error',
      fix: expect.any(String),
      target: 'tool forecast',
      message: 'has no description',
    });
  });

  it('loads the server with env.shared from frontmcp.config under the real environment, then removes it', async () => {
    writeConfig({}, { shared: { CHECK_SERVICE_URL: 'https://service.example.com', HOME_FROM_CONFIG: 'x' } });
    process.env['HOME_FROM_CONFIG'] = 'real';
    const seen: Array<string | undefined> = [];
    loadProjectServer.mockImplementation(async () => {
      seen.push(process.env['CHECK_SERVICE_URL'], process.env['HOME_FROM_CONFIG']);
      return { sdk: fakeSdk([]), serverConfig: {} };
    });
    try {
      await runCheck({});
      expect(seen).toEqual(['https://service.example.com', 'real']);
      expect(process.env['CHECK_SERVICE_URL']).toBeUndefined();
      expect(process.env['HOME_FROM_CONFIG']).toBe('real');
    } finally {
      delete process.env['HOME_FROM_CONFIG'];
    }
  });

  it('scans a { file } widget template and reports an output schema tools/list leaves out', async () => {
    fs.writeFileSync(path.join(projectDir, 'src', 'map.widget.tsx'), "export default () => fetch('/api/pins');\n");
    const fileWidget = { metadata: { name: 'map', ui: { template: { file: 'src/map.widget.tsx' } } } };
    const listOutput = {
      metadata: { name: 'list' },
      getUnlistedOutputSchemaReason: () => 'it is not an object schema or a union of object schemas',
    };
    loadProjectServer.mockResolvedValue({ sdk: fakeSdk([], [fileWidget, listOutput]), serverConfig: {} });
    const report = await runCheck({});
    expect(report.findings.map((finding) => `${finding.check} ${finding.target}: ${finding.message}`)).toEqual([
      'output-schema tool list: outputSchema: tools/list leaves it out, as it is not an object schema or a union of object schemas',
      'ui-csp widget of tool map: makes network requests but declares no ui.csp.connectDomains',
    ]);
  });
});
