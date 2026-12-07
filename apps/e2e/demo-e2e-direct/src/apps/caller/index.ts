import { App, Tool, ToolContext, ToolError } from '@frontmcp/sdk';

/** Keys a transport adds to `authInfo`: the session it serves, the HTTP session's payload and claims, itself. */
const TRANSPORT_KEYS = new Set(['sessionId', 'transport', 'sessionIdPayload', 'claims']);

@Tool({ name: 'describe_caller', description: 'The shape of the caller this request runs as', inputSchema: {} })
export class DescribeCallerTool extends ToolContext {
  async execute() {
    const authInfo = this.getAuthInfo() as Record<string, unknown> & {
      user?: { sub?: string };
      extra?: Record<string, unknown> & { principal?: { kind?: string } };
    };
    return {
      keys: Object.keys(authInfo)
        .filter((key) => !TRANSPORT_KEYS.has(key))
        .sort(),
      extraKeys: Object.keys(authInfo.extra ?? {}).sort(),
      principal: authInfo.extra?.principal?.kind ?? null,
      anonymous: this.auth.isAnonymous,
      anonymousSubject: authInfo.user?.sub?.startsWith('anon:') ?? false,
    };
  }
}

@Tool({ name: 'find_city', description: 'Finds a city by name', inputSchema: {} })
export class FindCityTool extends ToolContext {
  async execute(): Promise<{ city: string }> {
    throw new ToolError('City "Pariss" not found; did you mean Paris?', { code: 'CITY_NOT_FOUND' });
  }
}

@Tool({ name: 'weather.today', description: 'A namespaced tool name', inputSchema: {} })
export class WeatherTodayTool extends ToolContext {
  async execute() {
    return { text: 'Sunny' };
  }
}

export const callerTools = [DescribeCallerTool, FindCityTool, WeatherTodayTool];

@App({ name: 'Caller', tools: callerTools })
export class CallerApp {}
