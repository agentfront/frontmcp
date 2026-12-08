import { App } from '@frontmcp/sdk';

import ForecastArkTypeTool from './tools/forecast-arktype.tool';
import ForecastJsonSchemaTool from './tools/forecast-json-schema.tool';
import ForecastValibotTool from './tools/forecast-valibot.tool';
import ForecastZodTool from './tools/forecast-zod.tool';
import ReserveCityTool from './tools/reserve-city.tool';

@App({
  name: 'forecast',
  tools: [ForecastZodTool, ForecastValibotTool, ForecastArkTypeTool, ForecastJsonSchemaTool, ReserveCityTool],
})
export class ForecastApp {}
