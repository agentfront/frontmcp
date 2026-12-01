// The node:http host answers every request as the Express host does, with Express 4 installed (#948).
import { describeParityWithExpress } from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.parity';

it('runs the Express host on Express 4', () => {
  expect((jest.requireActual('express') as { query?: unknown }).query).toBeInstanceOf(Function);
});

describeParityWithExpress(4);
