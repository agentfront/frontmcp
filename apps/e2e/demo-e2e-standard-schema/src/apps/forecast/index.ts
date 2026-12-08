import { App } from '@frontmcp/sdk';

import RoundHoursJob from './jobs/round-hours.job';
import ScaleForecastJob from './jobs/scale-forecast.job';
import CountReportTool from './tools/count-report.tool';
import EitherShapeTool from './tools/either-shape.tool';
import ForecastArkTypeTool from './tools/forecast-arktype.tool';
import ForecastJsonSchemaTool from './tools/forecast-json-schema.tool';
import ForecastTypeBoxTool from './tools/forecast-typebox.tool';
import ForecastValibotTool from './tools/forecast-valibot.tool';
import ForecastZodTool from './tools/forecast-zod.tool';
import ReserveCityTool from './tools/reserve-city.tool';
import RoundTempTool from './tools/round-temp.tool';
import SearchTextTool from './tools/search-text.tool';
import PlanTripWorkflow from './workflows/plan-trip.workflow';

@App({
  name: 'forecast',
  tools: [
    ForecastZodTool,
    ForecastValibotTool,
    ForecastArkTypeTool,
    ForecastTypeBoxTool,
    ForecastJsonSchemaTool,
    ReserveCityTool,
    RoundTempTool,
    SearchTextTool,
    CountReportTool,
    EitherShapeTool,
  ],
  jobs: [ScaleForecastJob, RoundHoursJob],
  workflows: [PlanTripWorkflow],
})
export class ForecastApp {}
