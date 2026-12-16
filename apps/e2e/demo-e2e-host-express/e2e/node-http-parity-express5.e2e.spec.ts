// The node:http host answers every request as the Express host does, with Express 5 installed (#948).
import { describeParityWithExpress } from '../../../../libs/host-express/src/__tests__/node-http.host.parity';

it('runs the Express host on Express 5', () => {
  // Express 5 dropped `express.query`
  expect((jest.requireActual('express') as { query?: unknown }).query).toBeUndefined();
});

describeParityWithExpress();
