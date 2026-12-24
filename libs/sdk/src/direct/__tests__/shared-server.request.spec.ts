import { describeSharedServerRequests } from './shared-server.request.suite';

describeSharedServerRequests('Node', ['create()', 'createDirect()', 'createRequestListener()', 'connect()']);
