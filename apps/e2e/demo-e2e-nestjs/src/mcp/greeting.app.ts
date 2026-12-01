import { App } from '@frontmcp/sdk';

import GreetTool from './greet.tool';
import MeasureTool from './measure.tool';

@App({ name: 'greetings', tools: [GreetTool, MeasureTool] })
export class GreetingApp {}
