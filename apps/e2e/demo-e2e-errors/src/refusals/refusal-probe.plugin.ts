import {
  FlowControl,
  FlowHooksOf,
  Plugin,
  PublicMcpError,
  type ServerRequest,
  type ServerResponse,
} from '@frontmcp/sdk';

const HttpHook = FlowHooksOf('http:request');

/**
 * Acts on a request to the MCP endpoint as its `x-probe` header asks: throws a public or an internal error out of the
 * flow, as a hook or stage with a refusal or a bug would, or answers the request itself and stops with `handled()`.
 */
@Plugin({ name: 'refusal-probe' })
export class RefusalProbePlugin {
  @HttpHook.Will('router')
  probe(ctx: { rawInput: { request: ServerRequest; response: ServerResponse } }) {
    const { request, response } = ctx.rawInput;
    const probe = request.headers['x-probe'];
    if (probe === 'public') throw new PublicMcpError('The desk is closed today', 'DESK_CLOSED', 409);
    if (probe === 'internal') throw new Error('postgres://user:hunter2@db/desk refused the connection');
    if (probe === 'handled') {
      response.status(200).json({ answeredBy: 'refusal-probe' });
      FlowControl.handled();
    }
  }
}
