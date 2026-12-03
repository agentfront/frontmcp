import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { serverConfig } from './server.config';

@FrontMcp(serverConfig)
class CfMatrixServer {}

export default CfMatrixServer;
