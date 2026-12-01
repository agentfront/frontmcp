import { CHECK_IDS, failsAt, runChecks, type CheckSnapshot } from '../checks';

const describedTool = {
  name: 'get_weather',
  description: 'Current weather for a city',
  inputSchema: { type: 'object', properties: { city: { type: 'string', description: 'City name' } } },
  annotations: { readOnlyHint: true },
};

function snapshotWith(overrides: Partial<CheckSnapshot> = {}): CheckSnapshot {
  return {
    tools: [describedTool],
    resources: [{ uri: 'app://info', description: 'About the app' }],
    resourceTemplates: [{ uriTemplate: 'app://items/{id}', description: 'One item' }],
    prompts: [{ name: 'summarize', description: 'Summarize a text' }],
    declaredTools: [{ name: 'get_weather', app: 'weather', owner: 'app:weather' }],
    widgets: [],
    unlistedOutputSchemas: [],
    serverConfig: { info: { name: 'Weather', version: '1.0.0' } },
    packageJson: {},
    ...overrides,
  };
}

function findingsOf(snapshot: CheckSnapshot, check: string) {
  return runChecks(snapshot)
    .filter((finding) => finding.check === check)
    .map(({ target, message }) => `${target}: ${message}`);
}

describe('frontmcp check catalog', () => {
  it('finds nothing on a server that is ready to publish', () => {
    expect(runChecks(snapshotWith())).toEqual([]);
  });

  it('gives every check an id, a severity and a fix', () => {
    expect(CHECK_IDS).toEqual([
      'description',
      'tool-annotations',
      'input-descriptions',
      'output-schema',
      'ui-csp',
      'server-card',
      'registry-metadata',
      'auth-metadata',
      'tool-name-collision',
    ]);
    const [finding] = runChecks(snapshotWith({ prompts: [{ name: 'summarize' }] }));
    expect(finding).toEqual({
      check: 'description',
      severity: 'error',
      fix: expect.stringContaining('description'),
      target: 'prompt summarize',
      message: 'has no description',
    });
  });

  it('reports tools, resources, templates and prompts without a description', () => {
    const snapshot = snapshotWith({
      tools: [{ ...describedTool, description: '  ' }],
      resources: [{ uri: 'app://info' }],
      resourceTemplates: [{ uriTemplate: 'app://items/{id}' }],
      prompts: [{ name: 'summarize' }],
    });
    expect(findingsOf(snapshot, 'description')).toEqual([
      'tool get_weather: has no description',
      'resource app://info: has no description',
      'resource template app://items/{id}: has no description',
      'prompt summarize: has no description',
    ]);
  });

  it('asks for readOnlyHint, and for destructiveHint on a tool that changes data', () => {
    const snapshot = snapshotWith({
      tools: [
        { ...describedTool, name: 'unmarked', annotations: undefined },
        { ...describedTool, name: 'writer', annotations: { readOnlyHint: false } },
        { ...describedTool, name: 'deleter', annotations: { readOnlyHint: false, destructiveHint: true } },
      ],
    });
    expect(findingsOf(snapshot, 'tool-annotations')).toEqual([
      'tool unmarked: has no readOnlyHint annotation',
      'tool writer: changes data but has no destructiveHint annotation',
    ]);
    expect(runChecks(snapshot)[0].severity).toBe('warning');
  });

  it('lists the input fields without a description, nested ones included', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        city: { type: 'string' },
        address: { type: 'object', description: 'Where', properties: { zip: { type: 'string' } } },
        tags: { type: 'array', description: 'Tags', items: { type: 'object', properties: { key: {} } } },
      },
    };
    expect(findingsOf(snapshotWith({ tools: [{ ...describedTool, inputSchema }] }), 'input-descriptions')).toEqual([
      'tool get_weather: input fields without a description: city, address.zip, tags[].key',
    ]);
  });

  it('looks inside anyOf, oneOf and allOf alternatives for input fields', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        destination: {
          description: 'Where to send it',
          anyOf: [
            { type: 'object', properties: { email: { type: 'string' } } },
            { type: 'object', properties: { phone: { type: 'string' }, email: { type: 'string' } } },
          ],
        },
        when: { description: 'When', oneOf: [{ type: 'object', properties: { at: { type: 'string' } } }] },
      },
      allOf: [{ type: 'object', properties: { note: { type: 'string', description: 'A note' } } }],
    };
    expect(findingsOf(snapshotWith({ tools: [{ ...describedTool, inputSchema }] }), 'input-descriptions')).toEqual([
      'tool get_weather: input fields without a description: destination.email, destination.phone, when.at',
    ]);
  });

  it('validates a declared output schema without calling the tool', () => {
    const declaredTools = [
      { name: 'ok', owner: 'app:a', outputSchema: { type: 'object', properties: { temp: { type: 'number' } } } },
      { name: 'not_object', owner: 'app:a', outputSchema: { type: 'string' } },
      {
        name: 'broken',
        owner: 'app:a',
        outputSchema: {
          type: 'object',
          properties: { temp: { type: 'float' }, rows: { type: 'array', items: { type: 'object', required: ['id'] } } },
          required: ['temp', 'unit'],
        },
      },
    ];
    const unlistedOutputSchemas = [{ tool: 'rows', reason: 'it is not an object schema or a union of object schemas' }];
    expect(findingsOf(snapshotWith({ declaredTools, unlistedOutputSchemas }), 'output-schema')).toEqual([
      'tool rows: outputSchema: tools/list leaves it out, as it is not an object schema or a union of object schemas',
      'tool not_object: outputSchema: the outputSchema is not of type object',
      'tool broken: outputSchema: the schema requires "unit", which is not in its properties',
      'tool broken: outputSchema: temp has type "float"',
      'tool broken: outputSchema: rows[] requires "id", which is not in its properties',
    ]);
  });

  it('asks a widget that fetches or loads remote files to declare CSP domains', () => {
    const widgets = [
      { tool: 'static', source: '<div>{{output.temp}}</div>' },
      { tool: 'unknown_source' },
      { tool: 'fetcher', source: "(ctx) => `<script>fetch('https://api.example.com')</script>`" },
      {
        tool: 'declared',
        source: '<script>new WebSocket("wss://live.example.com")</script>',
        csp: { connectDomains: ['wss://live.example.com'] },
      },
      { tool: 'assets', source: '<img src="https://cdn.example.com/logo.png">', csp: { connectDomains: [] } },
    ];
    expect(findingsOf(snapshotWith({ widgets }), 'ui-csp')).toEqual([
      'widget of tool fetcher: makes network requests but declares no ui.csp.connectDomains',
      'widget of tool assets: loads files from another origin but declares no ui.csp.resourceDomains',
    ]);
  });

  it('checks the server card and server.json only when registry is configured', () => {
    const info = {
      name: 'Weather',
      version: '1.0.0',
      title: 'T'.repeat(101),
      websiteUrl: 'http://weather.example.com',
      icons: [{ src: 'https://weather.example.com/icon.png' }, { src: 'http://weather.example.com/icon.png' }],
    };
    expect(findingsOf(snapshotWith({ serverConfig: { info } }), 'server-card')).toEqual([]);
    expect(findingsOf(snapshotWith({ serverConfig: { info } }), 'registry-metadata')).toEqual([]);

    const serverConfig = { info, registry: { name: 'com.example/weather', description: 'Forecasts' } };
    expect(findingsOf(snapshotWith({ serverConfig }), 'server-card')).toEqual([
      'server card: info.title is over 100 characters, so the card leaves it out',
      'server card: info.websiteUrl is not an https URL, so the card leaves it out',
      'server card: the icon http://weather.example.com/icon.png is not an https URL of at most 255 characters, so the card leaves it out',
    ]);
    expect(findingsOf(snapshotWith({ serverConfig }), 'registry-metadata')).toEqual([
      expect.stringMatching(/^server\.json: title: /),
    ]);
  });

  it('reports server.json problems when only frontmcp.config sets registry', () => {
    const snapshot = snapshotWith({ registryCli: { packages: ['npm'] } });
    expect(findingsOf(snapshot, 'registry-metadata')).toEqual([
      expect.stringMatching(/^server\.json: Set @FrontMcp\(\{ registry: /),
    ]);
    const named = snapshotWith({
      serverConfig: {
        info: { name: 'W', version: '1.0.0' },
        registry: { name: 'com.example/weather', description: 'W' },
      },
      registryCli: { packages: ['npm'] },
      packageJson: { name: '@example/w', version: '1.0.0' },
    });
    expect(findingsOf(named, 'registry-metadata')).toEqual([expect.stringContaining('mcpName')]);
  });

  it('checks that the protected-resource metadata names a valid authorization server', () => {
    const configWith = (auth: Record<string, unknown>) => snapshotWith({ serverConfig: { auth } });
    expect(findingsOf(configWith({ mode: 'public' }), 'auth-metadata')).toEqual([]);
    expect(
      findingsOf(configWith({ mode: 'transparent', provider: 'https://idp.example.com' }), 'auth-metadata'),
    ).toEqual([]);
    expect(findingsOf(configWith({ mode: 'remote', provider: 'http://localhost:8080' }), 'auth-metadata')).toEqual([]);
    expect(
      findingsOf(
        configWith({ mode: 'transparent', provider: 'http://idp.example.com', resourceMetadata: { clientId: true } }),
        'auth-metadata',
      ),
    ).toEqual([
      'auth.provider: "http://idp.example.com" is not an https URL, so the protected-resource metadata names no valid authorization server',
      'auth.resourceMetadata.clientId: is true but auth.clientId is not set, so the protected-resource metadata publishes no client_id',
    ]);
  });

  it('reports a tool name two apps declare', () => {
    const declaredTools = [
      { name: 'lookup', app: 'beta', owner: 'app:beta' },
      { name: 'lookup', app: 'alpha', owner: 'app:alpha' },
      { name: 'other', app: 'alpha', owner: 'app:alpha' },
    ];
    expect(findingsOf(snapshotWith({ declaredTools }), 'tool-name-collision')).toEqual([
      'tool lookup: is declared by alpha, beta',
    ]);
  });

  it('skips disabled checks', () => {
    const snapshot = snapshotWith({ tools: [{ ...describedTool, description: undefined, annotations: undefined }] });
    expect(runChecks(snapshot, ['description']).map((finding) => finding.check)).toEqual(['tool-annotations']);
  });

  it('fails on errors, or on warnings too with failOn warning', () => {
    const warning = runChecks(snapshotWith({ tools: [{ ...describedTool, annotations: undefined }] }));
    expect(failsAt(warning, 'error')).toBe(false);
    expect(failsAt(warning, 'warning')).toBe(true);
    const error = runChecks(snapshotWith({ prompts: [{ name: 'summarize' }] }));
    expect(failsAt(error, 'error')).toBe(true);
    expect(failsAt([], 'warning')).toBe(false);
  });
});
