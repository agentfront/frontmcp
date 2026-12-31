/** The MCP headers of a 2026-07-28 request, and the configured headers that would contradict them. */
import { assertNoReservedHeaders, buildMcpRequestHeaders } from '../request-headers';

describe('buildMcpRequestHeaders', () => {
  it.each([
    ['tools/call', { name: 'report' }, 'report'],
    ['prompts/get', { name: 'greet' }, 'greet'],
    ['resources/read', { uri: 'notes://a' }, 'notes://a'],
    ['events/poll', { name: 'incident' }, 'incident'],
    ['events/stream', { name: 'incident' }, 'incident'],
    ['events/subscribe', { name: 'incident' }, 'incident'],
    ['events/unsubscribe', { name: 'incident' }, 'incident'],
    ['tasks/get', { taskId: 't-1' }, 't-1'],
    ['tasks/update', { taskId: 't-1' }, 't-1'],
    ['tasks/cancel', { taskId: 't-1' }, 't-1'],
  ])('names what %s is about', (method, params, name) => {
    expect(buildMcpRequestHeaders({ method, params })).toEqual({
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': method,
      'Mcp-Name': name,
    });
  });

  it.each(['tools/list', 'events/list', 'server/discover', 'subscriptions/listen'])('%s has no Mcp-Name', (method) => {
    const params = { name: 'a', uri: 'b', taskId: 'c' };
    expect(buildMcpRequestHeaders({ method, params })).not.toHaveProperty('Mcp-Name');
  });

  it('wraps a name that is not plain ASCII in the Base64 sentinel', () => {
    const headers = buildMcpRequestHeaders({ method: 'tasks/get', params: { taskId: 'tâche' } });
    expect(headers['Mcp-Name']).toBe(`=?base64?${Buffer.from('tâche').toString('base64')}?=`);
  });

  it('repeats the arguments the input schema marks', () => {
    const inputSchema = {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, query: { type: 'string' } },
    };
    const params = { name: 'incident', arguments: { region: 'west', query: 'open' } };
    expect(buildMcpRequestHeaders({ method: 'events/poll', params }, inputSchema)).toEqual({
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'events/poll',
      'Mcp-Name': 'incident',
      'Mcp-Param-Region': 'west',
    });
  });
});

describe('assertNoReservedHeaders', () => {
  it.each([
    'Accept',
    'content-type',
    'mcp-method',
    'Mcp-Name',
    'MCP-Protocol-Version',
    'Mcp-Param-Region',
    'mcp-session-id',
  ])('refuses %s by its name', (name) => {
    expect(() => assertNoReservedHeaders({ Authorization: 'Bearer a', [name]: 'x' })).toThrow(`The header "${name}"`);
  });

  it('accepts every other header, and none', () => {
    expect(() => assertNoReservedHeaders({ Authorization: 'Bearer a', 'X-Tenant': 'b' })).not.toThrow();
    expect(() => assertNoReservedHeaders(undefined)).not.toThrow();
  });
});
