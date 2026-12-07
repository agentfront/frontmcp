import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { CalcApp } from './calc.app';

@FrontMcp({ info: { name: 'Demo E2E Security Suite', version: '0.1.0' }, apps: [CalcApp], auth: { mode: 'public' } })
export default class Server {}
