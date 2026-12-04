import { FlowHooksOf, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

import { closeLog } from '../data/close-log';

const HttpHook = FlowHooksOf('http:request');

/** Records when the closing stage of an export_tickets request runs. */
@Plugin({ name: 'request-close', description: 'Records the closing stage of export_tickets requests' })
export default class RequestClosePlugin {
  @HttpHook.Did('finalize')
  closed(ctx: FlowCtxOf<'http:request'>) {
    const body = ctx.rawInput.request?.body as { params?: { name?: unknown } } | undefined;
    if (body?.params?.name === 'export_tickets') closeLog.record('http:finalize');
  }
}
