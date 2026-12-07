import { App } from '@frontmcp/sdk';

import ScaleForecastJob from './jobs/scale-forecast.job';
import ForecastArkTypeTool from './tools/forecast-arktype.tool';
import ForecastJsonSchemaTool from './tools/forecast-json-schema.tool';
import ForecastValibotTool from './tools/forecast-valibot.tool';
import ForecastZodTool from './tools/forecast-zod.tool';
import ReserveCityTool from './tools/reserve-city.tool';
import PlanTripWorkflow from './workflows/plan-trip.workflow';

@App({
  name: 'forecast',
  tools: [ForecastZodTool, ForecastValibotTool, ForecastArkTypeTool, ForecastJsonSchemaTool, ReserveCityTool],
  jobs: [ScaleForecastJob],
  workflows: [PlanTripWorkflow],
})
export class ForecastApp {}
