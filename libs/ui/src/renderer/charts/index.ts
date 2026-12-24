import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { styled } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import React, { useMemo } from 'react';

import { createLazyImport, esmShUrl, runtimeImportWithFallback } from '../common/lazy-import';
import { useLazyModule } from '../common/use-lazy-module';
import { useRendererTheme } from '../common/use-renderer-theme';
import type { ContentRenderer, RenderOptions } from '../types';

// ============================================
// Types
// ============================================

export interface ChartData {
  type: 'bar' | 'line' | 'area' | 'pie' | 'scatter' | 'radar' | 'composed';
  data: Record<string, unknown>[];
  xKey?: string;
  yKeys?: string[];
  colors?: string[];
  labels?: Record<string, string>;
  title?: string;
  width?: number;
  height?: number;
}

// ============================================
// Detection
// ============================================

const CHART_TYPE_RE = /"type"\s*:\s*"(?:bar|line|area|pie|scatter|radar|composed)"/;

export function isChart(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.charCodeAt(0) !== 0x7b) return false; // '{'
  return CHART_TYPE_RE.test(trimmed) && trimmed.includes('"data"');
}

// ============================================
// Lazy Import
// ============================================

/* eslint-disable @typescript-eslint/no-explicit-any */
interface RechartsModule {
  ResponsiveContainer: React.ComponentType<any>;
  BarChart: React.ComponentType<any>;
  LineChart: React.ComponentType<any>;
  AreaChart: React.ComponentType<any>;
  PieChart: React.ComponentType<any>;
  ScatterChart: React.ComponentType<any>;
  RadarChart: React.ComponentType<any>;
  ComposedChart: React.ComponentType<any>;
  Bar: React.ComponentType<any>;
  Line: React.ComponentType<any>;
  Area: React.ComponentType<any>;
  Pie: React.ComponentType<any>;
  Scatter: React.ComponentType<any>;
  Radar: React.ComponentType<any>;
  XAxis: React.ComponentType<any>;
  YAxis: React.ComponentType<any>;
  CartesianGrid: React.ComponentType<any>;
  Tooltip: React.ComponentType<any>;
  Legend: React.ComponentType<any>;
  PolarGrid: React.ComponentType<any>;
  PolarAngleAxis: React.ComponentType<any>;
  PolarRadiusAxis: React.ComponentType<any>;
  Cell: React.ComponentType<any>;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const lazyRecharts = createLazyImport<RechartsModule>('recharts', async () => {
  const mod = await runtimeImportWithFallback('recharts', esmShUrl('recharts@3', { external: ['react', 'react-dom'] }));
  return mod as unknown as RechartsModule;
});

// ============================================
// Styled Components
// ============================================

const ChartRoot = styled(Box, {
  name: 'FrontMcpChart',
  slot: 'Root',
})(({ theme }) => ({
  width: '100%',
  padding: theme.spacing(2),
}));

// ============================================
// Rows
// ============================================

/** A row as recharts gets it: recharts copies a row's own properties to the elements it draws. */
interface ChartRow {
  row: Record<string, unknown> | null;
  fill?: string;
}

function toChartRow(row: ChartRow['row']): ChartRow {
  return typeof row?.['fill'] === 'string' ? { row, fill: row['fill'] } : { row };
}

/** The `dataKey` that reads the field `key` of a row, or the one at a path such as `sales.total` or `sales[0].total`. */
function field(key: string): (entry: ChartRow) => unknown {
  const path = String(key)
    .split(/[.[\]]+/)
    .filter(Boolean);
  return ({ row }) => {
    const own = row?.[key];
    if (own !== undefined) return own;
    return path.reduce<unknown>((value, name) => (value as ChartRow['row'] | undefined)?.[name], row);
  };
}

// ============================================
// Component
// ============================================

interface ChartViewProps {
  config: ChartData;
  className?: string;
}

function ChartView({ config, className }: ChartViewProps): React.ReactElement {
  const themeValues = useRendererTheme();
  const recharts = useLazyModule(lazyRecharts);

  const colors = useMemo(() => config.colors ?? themeValues.seriesColors, [config.colors, themeValues.seriesColors]);

  if (!recharts) {
    return React.createElement(Alert, { severity: 'info' }, 'Loading chart library...');
  }

  const { ResponsiveContainer, Tooltip, Legend, CartesianGrid, XAxis, YAxis } = recharts;
  const height = config.height ?? 400;
  const xKey = config.xKey ?? 'name';
  const yKeys = config.yKeys ?? Object.keys(config.data?.[0] ?? {}).filter((k) => k !== xKey);

  const chartContent = renderChartType(
    recharts,
    config.type,
    Array.isArray(config.data) ? config.data.map(toChartRow) : [],
    xKey,
    yKeys,
    colors,
    themeValues.borderRadius,
  );

  return React.createElement(
    ChartRoot,
    { className },
    config.title &&
      React.createElement(
        Typography,
        { variant: 'subtitle1', gutterBottom: true, sx: { fontWeight: 600, textAlign: 'center' } },
        config.title,
      ),
    React.createElement(ResponsiveContainer, { width: '100%', height }, chartContent),
  );
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function renderChartType(
  rc: RechartsModule,
  type: ChartData['type'],
  data: ChartRow[],
  xKey: string,
  yKeys: string[],
  colors: string[],
  borderRadius: number,
): React.ReactElement {
  const commonProps: any = { data };
  const grid = React.createElement(rc.CartesianGrid, { strokeDasharray: '3 3', opacity: 0.3 });
  const xAxis = React.createElement(rc.XAxis, { dataKey: field(xKey), name: xKey });
  const yAxis = React.createElement(rc.YAxis);
  const tooltip = React.createElement(rc.Tooltip, { contentStyle: { borderRadius } });
  const legend = React.createElement(rc.Legend);

  switch (type) {
    case 'bar':
      return React.createElement(
        rc.BarChart,
        commonProps,
        grid,
        xAxis,
        yAxis,
        tooltip,
        legend,
        ...yKeys.map((key, i) =>
          React.createElement(rc.Bar, {
            key,
            dataKey: field(key),
            name: key,
            fill: colors[i % colors.length],
            radius: [borderRadius, borderRadius, 0, 0],
          }),
        ),
      );

    case 'line':
      return React.createElement(
        rc.LineChart,
        commonProps,
        grid,
        xAxis,
        yAxis,
        tooltip,
        legend,
        ...yKeys.map((key, i) =>
          React.createElement(rc.Line, {
            key,
            type: 'monotone',
            dataKey: field(key),
            name: key,
            stroke: colors[i % colors.length],
            strokeWidth: 2,
          }),
        ),
      );

    case 'area':
      return React.createElement(
        rc.AreaChart,
        commonProps,
        grid,
        xAxis,
        yAxis,
        tooltip,
        legend,
        ...yKeys.map((key, i) =>
          React.createElement(rc.Area, {
            key,
            type: 'monotone',
            dataKey: field(key),
            name: key,
            stroke: colors[i % colors.length],
            fill: colors[i % colors.length],
            fillOpacity: 0.3,
          }),
        ),
      );

    case 'pie':
      return React.createElement(
        rc.PieChart,
        {},
        tooltip,
        legend,
        React.createElement(
          rc.Pie,
          {
            data,
            dataKey: field(yKeys[0] ?? 'value'),
            nameKey: field(xKey),
            cx: '50%',
            cy: '50%',
            outerRadius: '80%',
            label: true,
          },
          ...data.map((_, i) => React.createElement(rc.Cell, { key: i, fill: colors[i % colors.length] })),
        ),
      );

    case 'scatter':
      return React.createElement(
        rc.ScatterChart,
        {},
        grid,
        xAxis,
        yAxis,
        tooltip,
        legend,
        ...yKeys.map((key, i) =>
          React.createElement(rc.Scatter, {
            key,
            name: key,
            dataKey: field(key),
            data,
            fill: colors[i % colors.length],
          }),
        ),
      );

    case 'radar':
      return React.createElement(
        rc.RadarChart,
        { cx: '50%', cy: '50%', outerRadius: '80%', data },
        React.createElement(rc.PolarGrid),
        React.createElement(rc.PolarAngleAxis, { dataKey: field(xKey) }),
        React.createElement(rc.PolarRadiusAxis),
        tooltip,
        legend,
        ...yKeys.map((key, i) =>
          React.createElement(rc.Radar, {
            key,
            name: key,
            dataKey: field(key),
            stroke: colors[i % colors.length],
            fill: colors[i % colors.length],
            fillOpacity: 0.3,
          }),
        ),
      );

    case 'composed':
      return React.createElement(
        rc.ComposedChart,
        commonProps,
        grid,
        xAxis,
        yAxis,
        tooltip,
        legend,
        ...yKeys.map((key, i) => {
          // Alternate between bar and line for composed charts
          if (i % 2 === 0) {
            return React.createElement(rc.Bar, {
              key,
              dataKey: field(key),
              name: key,
              fill: colors[i % colors.length],
              radius: [borderRadius, borderRadius, 0, 0],
            });
          }
          return React.createElement(rc.Line, {
            key,
            type: 'monotone',
            dataKey: field(key),
            name: key,
            stroke: colors[i % colors.length],
            strokeWidth: 2,
          });
        }),
      );

    default:
      return React.createElement(rc.BarChart, commonProps, grid, xAxis, yAxis, tooltip, legend);
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Eagerly start loading recharts
lazyRecharts.load().catch(() => {
  /* optional dep */
});

// ============================================
// Renderer
// ============================================

export class ChartsRenderer implements ContentRenderer {
  readonly type = 'chart';
  readonly priority = 80;

  canHandle(content: string): boolean {
    return isChart(content);
  }

  render(content: string, options?: RenderOptions): React.ReactElement {
    try {
      const config = JSON.parse(content) as ChartData;
      return React.createElement(ChartView, {
        config,
        className: options?.className ?? 'fmcp-chart-content',
      });
    } catch {
      return React.createElement(Alert, { severity: 'error' }, 'Invalid chart JSON');
    }
  }
}

export const chartsRenderer = new ChartsRenderer();
