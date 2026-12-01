// The built-in node:http host, as 2.0 runs it, passes every host conformance case.
import { hostKit } from '@frontmcp/sdk';

import { describeHostConformance } from '../host-conformance';
import { quietServerLogs } from './quiet-server-logs';

quietServerLogs();

describeHostConformance('the built-in host', { host: (options) => hostKit().createBuiltInHost(options) });
