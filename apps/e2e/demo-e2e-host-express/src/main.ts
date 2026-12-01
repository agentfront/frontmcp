import { expressHost } from '@frontmcp/host-express';
import { FrontMcp } from '@frontmcp/sdk';

import { expressServerConfig } from './express-server';

const port = parseInt(process.env['PORT'] ?? '3120', 10);

@FrontMcp({ ...expressServerConfig, http: { ...expressServerConfig.http, port, hostFactory: expressHost() } })
export default class Server {}
