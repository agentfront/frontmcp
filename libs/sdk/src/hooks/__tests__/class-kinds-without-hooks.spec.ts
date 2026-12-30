/** Flow hooks run on providers, plugins and entry classes. One on a class of another kind is named once. */
import 'reflect-metadata';

import { serveWithWarnings } from '../../__test-utils__/helpers/logged-warnings.helpers';
import { Adapter, App, AuthProvider, Channel, ChannelContext, LogTransport, Skill, ToolHook } from '../../index';

class Counted {
  @ToolHook.Did('execute')
  count() {
    throw new Error('never runs');
  }
}

@Adapter({ name: 'pets' })
class PetsAdapter extends Counted {
  options = { name: 'pets' };
  async fetch() {
    return {};
  }
}

@AuthProvider({ name: 'partner' })
class PartnerAuth extends Counted {}

@Channel({ name: 'orders', source: { type: 'manual' } })
class OrdersChannel extends ChannelContext {
  @ToolHook.Did('execute')
  count() {
    throw new Error('never runs');
  }
  async onEvent() {
    return { content: 'order' };
  }
}

@Skill({ name: 'refunds', description: 'Refunds', instructions: 'Refund an order' })
class RefundsSkill extends Counted {}

@App({
  id: 'crm',
  name: 'CRM',
  adapters: [PetsAdapter],
  authProviders: [PartnerAuth],
  channels: [OrdersChannel],
  skills: [RefundsSkill],
})
class CrmApp extends Counted {}

@LogTransport({ name: 'silent', description: 'Logs nothing' })
class SilentTransport extends Counted {
  log() {}
}

describe('hooks on a class of a kind that runs none', () => {
  it('are named once for each class, and the server starts', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (let start = 0; start < 2; start++) {
        const { server } = await serveWithWarnings({
          apps: [CrmApp],
          channels: { enabled: true },
          logging: { enableConsole: false, transports: [SilentTransport] },
        });
        await server.dispose();
      }
      const kinds = warn.mock.calls
        .map(([message]) => /^\[hook\] The @(\w+) class "(\w+)" declares hooks that never run: count\(\)/.exec(message))
        .flatMap((match) => (match ? [`${match[1]}:${match[2]}`] : []));
      expect(kinds.sort()).toEqual([
        'Adapter:PetsAdapter',
        'App:CrmApp',
        'AuthProvider:PartnerAuth',
        'Channel:OrdersChannel',
        'LogTransport:SilentTransport',
        'Skill:RefundsSkill',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
