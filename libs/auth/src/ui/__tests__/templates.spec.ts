/**
 * Templates Tests
 */
import { AUTH_PAGE_CSS } from '../auth-page-styles';
import {
  buildClientApprovalPage,
  buildConnectPage,
  buildConnectSuccessPage,
  buildConsentPage,
  buildErrorPage,
  buildFederatedLoginPage,
  buildFederatedStepPage,
  buildIncrementalAuthPage,
  buildLoginPage,
  buildToolConsentPage,
  escapeHtml,
  renderToHtml,
  type AppAuthCard,
  type ClientDetails,
  type ProviderCard,
  type ToolCard,
} from '../templates';

describe('escapeHtml (re-export)', () => {
  it('should escape HTML characters', () => {
    expect(escapeHtml('<script>')).toBe('&lt;script&gt;');
  });
});

describe('buildConsentPage', () => {
  const defaultParams = {
    apps: [
      {
        appId: 'app1',
        appName: 'Test App',
        description: 'A test application',
        requiredScopes: ['read', 'write'],
      } as AppAuthCard,
    ],
    clientName: 'Test Client',
    pendingAuthId: 'pending-123',
    csrfToken: 'csrf-token-456',
    callbackPath: '/oauth/callback',
  };

  it('should generate valid HTML', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should include client name in title', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('Authorize Test Client');
  });

  it('should include app name', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('Test App');
  });

  it('should include app description', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('A test application');
  });

  it('should include required scopes', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('read');
    expect(html).toContain('write');
  });

  it('should include CSRF token in form', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('name="csrf"');
    expect(html).toContain('value="csrf-token-456"');
  });

  it('should include pending auth ID in form', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('name="pending_auth_id"');
    expect(html).toContain('value="pending-123"');
  });

  it('should include authorize and skip buttons', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('value="authorize"');
    expect(html).toContain('value="skip"');
  });

  it('should include callback path in form action', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('action="/oauth/callback"');
  });

  it('should escape XSS in client name', () => {
    const html = buildConsentPage({
      ...defaultParams,
      clientName: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should show app icon if provided', () => {
    const html = buildConsentPage({
      ...defaultParams,
      apps: [
        {
          appId: 'app1',
          appName: 'Test App',
          iconUrl: 'https://example.com/icon.png',
        },
      ],
    });

    expect(html).toContain('https://example.com/icon.png');
    expect(html).toContain('<img');
  });

  it('should show initial letter fallback when no icon', () => {
    const html = buildConsentPage(defaultParams);

    expect(html).toContain('>T</div>'); // First letter of "Test App"
  });

  it('should handle multiple apps', () => {
    const html = buildConsentPage({
      ...defaultParams,
      apps: [
        { appId: 'app1', appName: 'First App' },
        { appId: 'app2', appName: 'Second App' },
        { appId: 'app3', appName: 'Third App' },
      ],
    });

    expect(html).toContain('First App');
    expect(html).toContain('Second App');
    expect(html).toContain('Third App');
  });

  it('should escape XSS in app name', () => {
    const html = buildConsentPage({
      ...defaultParams,
      apps: [{ ...defaultParams.apps[0], appName: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in app description', () => {
    const html = buildConsentPage({
      ...defaultParams,
      apps: [{ ...defaultParams.apps[0], description: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in required scopes', () => {
    const html = buildConsentPage({
      ...defaultParams,
      apps: [{ ...defaultParams.apps[0], requiredScopes: ['<script>alert("xss")</script>'] }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('buildIncrementalAuthPage', () => {
  const defaultParams = {
    app: {
      appId: 'app1',
      appName: 'Test App',
      description: 'Test description',
    } as AppAuthCard,
    toolId: 'test_tool',
    sessionHint: 'session-123',
    callbackPath: '/oauth/incremental',
  };

  it('should generate valid HTML', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should show authorization required message', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('Authorization Required');
  });

  it('should include tool ID', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('test_tool');
  });

  it('should include app name', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('Test App');
  });

  it('should include session hint in form', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('name="pending_auth_id"');
    expect(html).toContain('value="session-123"');
  });

  // GHSA-2c4g-9c8x-6m8g: the page must NOT submit its own incremental flag.
  // Whether a callback is incremental is decided from the server's pending
  // record; a hidden form field is client input and was forgeable.
  it('submits only the pending id, never a client-supplied incremental flag', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('name="pending_auth_id"');
    expect(html).not.toContain('name="incremental"');
    expect(html).not.toContain('name="app_id"');
  });

  it('should have cancel and authorize buttons', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('Cancel');
    expect(html).toContain('Authorize');
  });

  it('should use centered card layout', () => {
    const html = buildIncrementalAuthPage(defaultParams);

    expect(html).toContain('flex items-center justify-center');
  });

  it('should escape XSS in app name', () => {
    const html = buildIncrementalAuthPage({
      ...defaultParams,
      app: { ...defaultParams.app, appName: '<script>alert("xss")</script>' },
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in app description', () => {
    const html = buildIncrementalAuthPage({
      ...defaultParams,
      app: { ...defaultParams.app, description: '<script>alert("xss")</script>' },
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in tool ID', () => {
    const html = buildIncrementalAuthPage({
      ...defaultParams,
      toolId: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('buildFederatedLoginPage', () => {
  const defaultParams = {
    providers: [
      {
        providerId: 'github',
        providerName: 'GitHub',
        mode: 'transparent',
        appIds: ['app1'],
        isPrimary: true,
      } as ProviderCard,
    ],
    clientName: 'Test Client',
    pendingAuthId: 'pending-123',
    callbackPath: '/oauth/federated',
  };

  it('should generate valid HTML', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should include provider name', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('GitHub');
  });

  it('should show primary badge for primary provider', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('Primary');
  });

  it('should show mode', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('Mode: transparent');
  });

  it('should show app IDs', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('Apps: app1');
  });

  it('should include select all checkbox', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('id="select-all"');
    expect(html).toContain('Select all providers');
  });

  it('should include email input', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('type="email"');
    expect(html).toContain('name="email"');
  });

  it('should have Skip All and Continue buttons', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('Skip All');
    expect(html).toContain('Continue');
  });

  it('should pre-check primary provider', () => {
    const html = buildFederatedLoginPage(defaultParams);

    expect(html).toContain('checked');
  });

  it('renders a required provider checked and required, with no way to skip it, when skipping is off', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      allowSkip: false,
      providers: [{ providerId: 'tasks', providerName: 'tasks', mode: 'public', appIds: ['tasks'], required: true }],
    });

    expect(html).toMatch(/value="tasks"[^>]*checked required>/);
    expect(html).not.toContain('Skip All');
    expect(html).not.toContain('can be authorized later');
  });

  it('should handle multiple providers', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      providers: [
        { providerId: 'github', providerName: 'GitHub', mode: 'transparent', appIds: [], isPrimary: true },
        { providerId: 'google', providerName: 'Google', mode: 'local', appIds: [] },
      ],
    });

    expect(html).toContain('GitHub');
    expect(html).toContain('Google');
  });

  it('should show provider URL when provided', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      providers: [
        {
          providerId: 'custom',
          providerName: 'Custom Provider',
          providerUrl: 'https://auth.custom.com',
          mode: 'remote',
          appIds: [],
        },
      ],
    });

    expect(html).toContain('https://auth.custom.com');
  });

  it('should escape XSS in provider name', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      providers: [{ ...defaultParams.providers[0], providerName: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in provider URL', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      providers: [{ ...defaultParams.providers[0], providerUrl: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in app IDs', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      providers: [{ ...defaultParams.providers[0], appIds: ['<script>alert("xss")</script>'] }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in client name', () => {
    const html = buildFederatedLoginPage({
      ...defaultParams,
      clientName: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('buildToolConsentPage', () => {
  const defaultParams = {
    tools: [
      {
        toolId: 'tool1',
        toolName: 'Create Issue',
        description: 'Creates a GitHub issue',
        appId: 'github',
        appName: 'GitHub',
      } as ToolCard,
    ],
    clientName: 'Test Client',
    pendingAuthId: 'pending-123',
    csrfToken: 'csrf-456',
    callbackPath: '/oauth/tools',
  };

  it('should generate valid HTML', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should include page title', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('Select Tools to Enable');
  });

  it('should include tool name', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('Create Issue');
  });

  it('should include tool description', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('Creates a GitHub issue');
  });

  it('should group tools by app', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('GitHub');
  });

  it('should include select all checkbox', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('id="select-all"');
    expect(html).toContain('Select all tools');
  });

  it('should include toggle all button per app', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('Toggle All');
  });

  it('should show selection count', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('1 of 1 selected');
  });

  it('should have Cancel and Confirm buttons', () => {
    const html = buildToolConsentPage(defaultParams);

    expect(html).toContain('Cancel');
    expect(html).toContain('Confirm Selection');
  });

  it('should show user info when provided', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      userName: 'John Doe',
      userEmail: 'john@example.com',
    });

    expect(html).toContain('Signed in as');
    expect(html).toContain('John Doe');
  });

  it('should show email when userName not provided', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      userEmail: 'john@example.com',
    });

    expect(html).toContain('john@example.com');
  });

  it('should handle multiple tools from same app', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      tools: [
        { toolId: 'tool1', toolName: 'Tool One', appId: 'app1', appName: 'App' },
        { toolId: 'tool2', toolName: 'Tool Two', appId: 'app1', appName: 'App' },
      ],
    });

    expect(html).toContain('Tool One');
    expect(html).toContain('Tool Two');
    expect(html).toContain('2 of 2 selected');
  });

  it('should handle tools from multiple apps', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      tools: [
        { toolId: 'tool1', toolName: 'GitHub Tool', appId: 'github', appName: 'GitHub' },
        { toolId: 'tool2', toolName: 'Slack Tool', appId: 'slack', appName: 'Slack' },
      ],
    });

    expect(html).toContain('GitHub');
    expect(html).toContain('Slack');
  });

  it('should escape XSS in tool name', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      tools: [{ ...defaultParams.tools[0], toolName: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in tool description', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      tools: [{ ...defaultParams.tools[0], description: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in app name', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      tools: [{ ...defaultParams.tools[0], appName: '<script>alert("xss")</script>' }],
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in user name', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      userName: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in user email', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      userEmail: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  // ---- Consent config flag honoring ----

  const twoTools = [
    { toolId: 'tool1', toolName: 'Create Issue', description: 'Creates an issue', appId: 'github', appName: 'GitHub' },
    { toolId: 'tool2', toolName: 'List Issues', description: 'Lists issues', appId: 'github', appName: 'GitHub' },
  ] as ToolCard[];

  it('POSTs back to the callback path with a consent_submitted marker', () => {
    const html = buildToolConsentPage(defaultParams);
    expect(html).toContain('method="POST"');
    expect(html).not.toContain('method="GET"');
    expect(html).toContain('action="/oauth/tools"');
    expect(html).toContain('name="consent_submitted"');
  });

  it('honors showDescriptions:false by omitting tool descriptions', () => {
    const shown = buildToolConsentPage({ ...defaultParams, tools: twoTools, showDescriptions: true });
    expect(shown).toContain('Creates an issue');

    const hidden = buildToolConsentPage({ ...defaultParams, tools: twoTools, showDescriptions: false });
    expect(hidden).not.toContain('Creates an issue');
    expect(hidden).not.toContain('Lists issues');
    // Tool names are still present.
    expect(hidden).toContain('Create Issue');
  });

  it('honors customMessage by replacing the default subtitle', () => {
    const html = buildToolConsentPage({ ...defaultParams, customMessage: 'Pick the tools you trust this agent with.' });
    expect(html).toContain('Pick the tools you trust this agent with.');
    expect(html).not.toContain('You can change this later.');
  });

  it('escapes XSS in customMessage', () => {
    const html = buildToolConsentPage({ ...defaultParams, customMessage: '<script>alert(1)</script>' });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('honors allowSelectAll:false by removing the select-all and toggle-all controls', () => {
    const html = buildToolConsentPage({ ...defaultParams, tools: twoTools, allowSelectAll: false });
    expect(html).not.toContain('id="select-all"');
    expect(html).not.toContain('Select all tools');
    expect(html).not.toContain('Toggle All');
  });

  it('honors requireSelection by wiring the submit button to disable at zero selected', () => {
    const required = buildToolConsentPage({ ...defaultParams, tools: twoTools, requireSelection: true });
    expect(required).toContain('id="consent-submit"');
    expect(required).toContain('submitBtn.disabled = checked.length === 0');

    const optional = buildToolConsentPage({ ...defaultParams, tools: twoTools, requireSelection: false });
    expect(optional).not.toContain('submitBtn.disabled = checked.length === 0');
  });

  it('honors defaultSelectedTools by pre-checking only the listed tools', () => {
    const html = buildToolConsentPage({ ...defaultParams, tools: twoTools, defaultSelectedTools: ['tool1'] });
    // tool1 is checked, tool2 is not.
    expect(html).toContain('value="tool1" class="mt-0.5 w-5 h-5 rounded border-gray-300" checked');
    expect(html).toContain('value="tool2" class="mt-0.5 w-5 h-5 rounded border-gray-300">');
    // Count reflects 1 of 2 pre-checked.
    expect(html).toContain('1 of 2 selected');
  });

  it('pre-checks ALL tools when defaultSelectedTools is omitted (historical default)', () => {
    const html = buildToolConsentPage({ ...defaultParams, tools: twoTools });
    expect(html).toContain('value="tool1" class="mt-0.5 w-5 h-5 rounded border-gray-300" checked');
    expect(html).toContain('value="tool2" class="mt-0.5 w-5 h-5 rounded border-gray-300" checked');
    expect(html).toContain('2 of 2 selected');
  });

  it('honors groupByApp:false by rendering a flat list (no per-app header)', () => {
    const grouped = buildToolConsentPage({ ...defaultParams, tools: twoTools, groupByApp: true });
    expect(grouped).toContain('data-app="github"');

    const flat = buildToolConsentPage({ ...defaultParams, tools: twoTools, groupByApp: false });
    expect(flat).toContain('data-app="__all__"');
    expect(flat).not.toContain('data-app="github"');
    // Both tools still render.
    expect(flat).toContain('Create Issue');
    expect(flat).toContain('List Issues');
  });

  it('renders an error banner when an error is provided', () => {
    const html = buildToolConsentPage({ ...defaultParams, error: 'Please select at least one tool to continue.' });
    expect(html).toContain('Please select at least one tool to continue.');
    expect(html).toContain('bg-red-50');
  });

  it('renders round-trip hidden fields (identity / federated context)', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      hiddenFields: [
        { name: 'email', value: 'user@test.local' },
        { name: 'consent_session', value: 'fed-session-123' },
      ],
    });
    expect(html).toContain('name="email" value="user@test.local"');
    expect(html).toContain('name="consent_session" value="fed-session-123"');
  });

  it('escapes XSS in hidden field values', () => {
    const html = buildToolConsentPage({
      ...defaultParams,
      hiddenFields: [{ name: 'name', value: '"><script>alert(1)</script>' }],
    });
    expect(html).not.toContain('<script>alert(1)</script>');
  });
});

describe('buildLoginPage', () => {
  const defaultParams = {
    clientName: 'Test Client',
    scope: 'openid profile email',
    pendingAuthId: 'pending-123',
    callbackPath: '/oauth/login',
  };

  it('should generate valid HTML', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should include Sign In title', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('Sign In');
  });

  it('should include client name', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('Test Client');
  });

  it('should show requested scopes', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('openid');
    expect(html).toContain('profile');
    expect(html).toContain('email');
  });

  it('should include email input', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('type="email"');
    expect(html).toContain('id="email"');
    expect(html).toContain('name="email"');
    expect(html).toContain('required');
  });

  it('should include optional name input', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('type="text"');
    expect(html).toContain('id="name"');
    expect(html).toContain('name="name"');
    expect(html).toContain('(optional)');
  });

  it('should include pending auth ID', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('name="pending_auth_id"');
    expect(html).toContain('value="pending-123"');
  });

  it('should have Authorize button', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('Authorize');
    expect(html).toMatch(/<button[^>]*>[\s\S]*Authorize[\s\S]*<\/button>/);
  });

  it('should handle empty scope', () => {
    const html = buildLoginPage({
      ...defaultParams,
      scope: '',
    });

    // Should not crash, should still be valid HTML
    expect(html).toContain('<!DOCTYPE html>');
  });

  it('should use centered card layout', () => {
    const html = buildLoginPage(defaultParams);

    expect(html).toContain('flex items-center justify-center');
  });

  it('should escape XSS in client name', () => {
    const html = buildLoginPage({
      ...defaultParams,
      clientName: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in scope', () => {
    const html = buildLoginPage({
      ...defaultParams,
      scope: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  // --------------------------------------------------------------
  // Checkpoint 3a — extended login page (custom fields/title/error)
  // --------------------------------------------------------------

  it('renders custom fields in place of the default email/name inputs', () => {
    const html = buildLoginPage({
      ...defaultParams,
      extraFields: [
        { name: 'apiKey', type: 'password', label: 'API Key', required: true, placeholder: 'sk-...' },
        {
          name: 'region',
          type: 'select',
          label: 'Region',
          options: [
            { value: 'us', label: 'United States' },
            { value: 'eu', label: 'Europe' },
          ],
        },
      ],
    });

    // Custom fields are present…
    expect(html).toContain('name="apiKey"');
    expect(html).toContain('type="password"');
    expect(html).toContain('API Key');
    expect(html).toContain('<select');
    expect(html).toContain('United States');
    // …and the default email input is gone (replaced).
    expect(html).not.toContain('name="email"');
    expect(html).not.toContain('(optional)');
  });

  it('renders an error banner when provided', () => {
    const html = buildLoginPage({ ...defaultParams, error: 'Invalid API key' });
    expect(html).toContain('Invalid API key');
  });

  it('escapes XSS in an error banner', () => {
    const html = buildLoginPage({ ...defaultParams, error: '<img src=x onerror=alert(1)>' });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });

  it('uses a custom title, subtitle, and logo', () => {
    const html = buildLoginPage({
      ...defaultParams,
      title: 'Welcome Back',
      subtitle: 'Enter your credentials',
      logoUri: 'https://acme.example/logo.png',
    });
    expect(html).toContain('Welcome Back');
    expect(html).toContain('Enter your credentials');
    expect(html).toContain('https://acme.example/logo.png');
    // Default heading is overridden.
    expect(html).not.toContain('>Sign In<');
  });

  it('renders a hidden field without a visible label', () => {
    const html = buildLoginPage({
      ...defaultParams,
      extraFields: [{ name: 'tenant', type: 'hidden', value: 'acme' }],
    });
    expect(html).toContain('type="hidden"');
    expect(html).toContain('name="tenant"');
    expect(html).toContain('value="acme"');
  });

  it('pre-fills custom field values (re-render after error)', () => {
    const html = buildLoginPage({
      ...defaultParams,
      extraFields: [{ name: 'username', type: 'text', label: 'Username', value: 'alice' }],
    });
    expect(html).toContain('value="alice"');
  });
});

describe('buildErrorPage', () => {
  const defaultParams = {
    error: 'access_denied',
    description: 'The user denied the authorization request.',
  };

  it('should generate valid HTML', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');
  });

  it('should show Authorization Error title', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('Authorization Error');
  });

  it('should show error code', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('access_denied');
  });

  it('should show error description', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('The user denied the authorization request.');
  });

  it('should escape XSS in error', () => {
    const html = buildErrorPage({
      error: '<script>alert("xss")</script>',
      description: 'Test',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should escape XSS in description', () => {
    const html = buildErrorPage({
      error: 'error',
      description: '<script>alert("xss")</script>',
    });

    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should use centered card layout', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('flex items-center justify-center');
  });

  it('should show error icon', () => {
    const html = buildErrorPage(defaultParams);

    expect(html).toContain('<svg');
    expect(html).toContain('text-red-600');
  });
});

describe('renderToHtml', () => {
  it('should return input unchanged', () => {
    const input = '<html><body>Content</body></html>';
    const result = renderToHtml(input);

    expect(result).toBe(input);
  });

  it('should ignore options', () => {
    const input = '<html><body>Content</body></html>';
    const result = renderToHtml(input, { title: 'Ignored' });

    expect(result).toBe(input);
  });
});

describe('buildFederatedStepPage', () => {
  const provider: ProviderCard = { providerId: 'tasks', providerName: 'tasks', mode: 'public', appIds: ['tasks'] };
  const params = {
    provider,
    clientName: 'Desk <companion>',
    pendingAuthId: 'pending-1',
    callbackPath: '/oauth/callback',
    csrfToken: 'csrf-1',
  };

  it('posts the step, its CSRF token and the pending authorization, with Continue as the default button', () => {
    const html = buildFederatedStepPage({
      ...params,
      step: { index: 1, count: 3, last: false, canGoBack: true, canSkip: true },
    });

    expect(html).toContain('Step 2 of 3');
    expect(html).toContain('name="federated_step" value="1"');
    expect(html).toContain('name="csrf" value="csrf-1"');
    expect(html).toContain('name="pending_auth_id" value="pending-1"');
    expect(html).toContain('Desk &lt;companion&gt;');
    expect(html.indexOf('value="continue"')).toBeLessThan(html.indexOf('value="skip"'));
    expect(html.indexOf('value="skip"')).toBeLessThan(html.indexOf('value="back"'));
    expect(html).toMatch(/value="back" formnovalidate/);
    expect(html).not.toContain('name="email"');
  });

  it('asks for the email on the last step and offers neither Back on the first step nor Skip for a required one', () => {
    const html = buildFederatedStepPage({
      ...params,
      step: { index: 0, count: 1, last: true, canGoBack: false, canSkip: false },
      error: 'Unknown <account>',
    });

    expect(html).toContain('name="email"');
    expect(html).toContain('Finish');
    expect(html).not.toContain('value="back"');
    expect(html).not.toContain('value="skip"');
    expect(html).not.toContain('authorized later');
    expect(html).toContain('Unknown &lt;account&gt;');
  });
});

describe('built-in pages load nothing from a third party (#1480)', () => {
  const app: AppAuthCard = { appId: 'notes', appName: 'Notes', requiredScopes: ['notes:read'] };
  const provider: ProviderCard = { providerId: 'github', providerName: 'GitHub', mode: 'remote', appIds: ['notes'] };
  const tool: ToolCard = { toolId: 'create-note', toolName: 'create-note', appId: 'notes', appName: 'Notes' };
  const common = { clientName: 'Claude', pendingAuthId: 'pa', callbackPath: '/oauth/callback', csrfToken: 'c' };
  const pages: Record<string, string> = {
    login: buildLoginPage({ ...common, scope: 'read' }),
    consent: buildConsentPage({ ...common, apps: [app] }),
    incremental: buildIncrementalAuthPage({ app, toolId: 't', sessionHint: 'pa', callbackPath: '/oauth/callback' }),
    federated: buildFederatedLoginPage({ ...common, providers: [provider] }),
    'federated step': buildFederatedStepPage({
      ...common,
      provider,
      step: { index: 0, count: 1, last: true, canGoBack: false, canSkip: true },
    }),
    'tool consent': buildToolConsentPage({ ...common, tools: [tool] }),
    'client approval': buildClientApprovalPage({ ...common, client: { listed: false } }),
    connect: buildConnectPage({ token: 't', field: { name: 'apiKey', type: 'password' }, action: '/oauth/connect' }),
    'connect success': buildConnectSuccessPage({ key: 'jira' }),
    error: buildErrorPage({ error: 'invalid_request', description: 'Bad request' }),
  };

  it.each(Object.entries(pages))(
    'the %s page inlines its stylesheet and references no external host',
    (_name, html) => {
      expect(html).toContain(`<style>${AUTH_PAGE_CSS}</style>`);
      expect(html).not.toMatch(/<script[^>]+src=|<link|@import/);
      // The stylesheet's license banner names tailwindcss.com; nothing else names a host.
      expect(html.replace(/\/\*![^*]*\*\//g, '')).not.toMatch(/https?:\/\//);
    },
  );
});

describe('pages that name a client show where its code goes', () => {
  const cimdClient: ClientDetails = {
    clientId: 'https://client.acme.example/oauth/client.json',
    redirectUri: 'https://app.acme.example/cb',
    listed: false,
  };
  const registeredClient: ClientDetails = {
    clientId: 'b1946ac9',
    redirectUri: 'http://127.0.0.1:5555/cb',
    listed: true,
  };
  const provider: ProviderCard = { providerId: 'github', providerName: 'GitHub', mode: 'remote', appIds: [] };
  const tool: ToolCard = { toolId: 'create-note', toolName: 'create-note', appId: 'notes', appName: 'Notes' };
  const common = { clientName: 'Acme Assistant', pendingAuthId: 'pa', callbackPath: '/oauth/callback', csrfToken: 'c' };
  const pages = (client: ClientDetails): Record<string, string> => ({
    login: buildLoginPage({ ...common, client, scope: 'read' }),
    consent: buildConsentPage({ ...common, client, apps: [] }),
    federated: buildFederatedLoginPage({ ...common, client, providers: [provider] }),
    'federated step': buildFederatedStepPage({
      ...common,
      client,
      provider,
      step: { index: 0, count: 1, last: true, canGoBack: false, canSkip: true },
    }),
    'tool consent': buildToolConsentPage({ ...common, client, tools: [tool] }),
    'client approval': buildClientApprovalPage({ ...common, client }),
  });

  it.each(Object.entries(pages(cimdClient)))(
    'the %s page names the host of the redirect and of a URL client_id, and marks a client that is not listed',
    (_name, html) => {
      expect(html).toContain('<bdi>Acme Assistant</bdi>');
      expect(html).toContain('Published by:</span> <span class="font-mono">client.acme.example</span>');
      expect(html).toContain('Returns to:</span> <span class="font-mono">app.acme.example</span>');
      expect(html).toContain(
        'Not listed by this server. Continue only if you started this sign-in and trust <span class="font-mono">app.acme.example</span>.',
      );
    },
  );

  it.each(Object.entries(pages(registeredClient)))(
    'the %s page shows a listed client by its redirect host only, without the mark',
    (_name, html) => {
      expect(html).toContain('Returns to:</span> <span class="font-mono">127.0.0.1:5555</span>');
      expect(html).not.toContain('Published by');
      expect(html).not.toContain('b1946ac9');
      expect(html).not.toContain('Not listed by this server');
    },
  );

  it('isolates a right-to-left name and escapes it', () => {
    const html = buildLoginPage({ ...common, clientName: '<b>אב</b>', scope: '' });

    expect(html).toContain('Authorize access to <bdi>&lt;b&gt;אב&lt;/b&gt;</bdi>');
    expect(html).toContain('Client: <bdi>&lt;b&gt;אב&lt;/b&gt;</bdi>');
  });

  it('shows no details when the caller gives none', () => {
    expect(buildLoginPage({ ...common, scope: '' })).not.toContain('Returns to');
  });
});

describe('buildClientApprovalPage', () => {
  const html = buildClientApprovalPage({
    clientName: 'Acme Assistant',
    client: { redirectUri: 'https://app.acme.example/cb', listed: false },
    csrfToken: 'csrf-token',
    callbackPath: '/oauth/provider/_consent/callback',
    userName: 'Nour',
    hiddenFields: [{ name: 'consent_session', value: 'session-1' }],
  });

  it('posts the CSRF token and the hidden fields to the callback', () => {
    expect(html).toContain('<form method="POST" action="/oauth/provider/_consent/callback">');
    expect(html).toContain('<input type="hidden" name="csrf" value="csrf-token">');
    expect(html).toContain('<input type="hidden" name="consent_session" value="session-1">');
  });

  it('offers Approve, and Deny as action=deny', () => {
    expect(html).toMatch(/<button type="submit" class="[^"]*">Approve<\/button>/);
    expect(html).toMatch(/<button type="submit" name="action" value="deny"[^>]*>\s*Deny\s*<\/button>/);
  });

  it('says who is signed in', () => {
    expect(html).toContain('Signed in as: </span>');
    expect(html).toContain('Nour');
  });
});

describe('buildConnectPage with a confirmation code', () => {
  it('asks for the code before the credential, and only when given a code field', () => {
    const field = { name: 'value', type: 'password' as const, label: 'API key' };
    const codeField = { name: 'confirmationCode', type: 'text' as const, label: 'Confirmation code', required: true };

    const withCode = buildConnectPage({ token: 't', field, codeField, action: '/oauth/connect' });
    const withoutCode = buildConnectPage({ token: 't', field, action: '/oauth/connect' });

    expect(withCode.indexOf('name="confirmationCode"')).toBeGreaterThan(-1);
    expect(withCode.indexOf('name="confirmationCode"')).toBeLessThan(withCode.indexOf('name="value"'));
    expect(withoutCode).not.toContain('confirmationCode');
  });
});
