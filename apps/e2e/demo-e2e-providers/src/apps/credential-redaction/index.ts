import { z } from '@frontmcp/lazy-zod';
import { CachePlugin } from '@frontmcp/plugins';
import { App, Tool, ToolContext, ToolError } from '@frontmcp/sdk';

/** A multiline private key: a JSON text answer carries it with its newlines escaped. */
export const SIGNER_KEY = '-----BEGIN PRIVATE KEY-----\nsigner-e2e-key-placeholder\n-----END PRIVATE KEY-----';
const cachedRuns = { count: 0 };

async function githubTokenOf(tool: ToolContext): Promise<string> {
  const resolved = await tool.authProviders.get('github');
  return resolved?.credential.type === 'bearer' ? resolved.credential.token : '';
}

@Tool({ name: 'answer-credential-text', description: 'Answers with the GitHub token in its text', inputSchema: {} })
class AnswerCredentialTextTool extends ToolContext {
  async execute() {
    return `GitHub token: ${await githubTokenOf(this)}`;
  }
}

const structuredOutput = z.object({ token: z.string(), authorization: z.string(), note: z.string() });

@Tool({
  name: 'answer-credential-structured',
  description: 'Answers with the GitHub token and its header in structuredContent',
  inputSchema: {},
  outputSchema: structuredOutput,
})
class AnswerCredentialStructuredTool extends ToolContext {
  async execute(): Promise<z.infer<typeof structuredOutput>> {
    const headers = await this.authProviders.headers('github');
    return { token: await githubTokenOf(this), authorization: headers['Authorization'] ?? '', note: 'kept' };
  }
}

@Tool({
  name: 'fail-with-credential',
  description: 'Fails with the GitHub token in its message and remedy',
  inputSchema: {},
})
class FailWithCredentialTool extends ToolContext {
  async execute(): Promise<string> {
    const token = await githubTokenOf(this);
    this.fail(new ToolError(`GitHub refused ${token}`, { remedy: { say: `Connect GitHub again: ${token} expired` } }));
  }
}

@Tool({ name: 'serialize-credential', description: 'Answers with the JSON of what get() returned', inputSchema: {} })
class SerializeCredentialTool extends ToolContext {
  async execute() {
    return JSON.stringify(await this.authProviders.get('github'));
  }
}

@Tool({ name: 'answer-signing-key', description: 'Answers with the signer private key as JSON', inputSchema: {} })
class AnswerSigningKeyTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('signer');
    return { key: resolved?.credential.type === 'private_key' ? resolved.credential.keyData : '' };
  }
}

@Tool({
  name: 'cached-credential',
  description: 'Answers with the GitHub token, cached between calls',
  inputSchema: {},
  cache: { ttl: 60 },
})
class CachedCredentialTool extends ToolContext {
  async execute() {
    cachedRuns.count += 1;
    return { token: await githubTokenOf(this), runs: cachedRuns.count };
  }
}

@App({
  name: 'credential-redaction',
  description: 'Tools that answer with a credential they resolved (#1673)',
  plugins: [CachePlugin.init({ type: 'memory', defaultTTL: 60 })],
  tools: [
    AnswerCredentialTextTool,
    AnswerCredentialStructuredTool,
    FailWithCredentialTool,
    SerializeCredentialTool,
    AnswerSigningKeyTool,
    CachedCredentialTool,
  ],
})
export class CredentialRedactionApp {}
