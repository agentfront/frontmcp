import { FlowHooksOf, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

const HttpHook = FlowHooksOf('http:request');

/** Marks each CORS preflight it sees, and allows the tenant origin the server's own list leaves out. */
@Plugin({ name: 'tenant-cors', description: 'Allows a tenant origin on CORS preflights' })
export default class TenantCorsPlugin {
  @HttpHook.Did('resolveCors')
  allowTenant(ctx: FlowCtxOf<'http:request'>) {
    const answer = ctx.state.corsPreflight;
    if (!answer) return;
    answer.headers['X-Preflight-Seen'] = 'yes';
    const { headers } = ctx.rawInput.request as { headers: Record<string, string | undefined> };
    if (headers['origin'] === 'https://tenant.example') {
      answer.headers['Access-Control-Allow-Origin'] = 'https://tenant.example';
      answer.headers['Access-Control-Allow-Methods'] = 'POST';
    }
  }
}
