import {
  Chart,
  ChartDataset,
  ChartEvent,
  ChartType,
  ChartTypeRegistry,
  Filler,
  Legend,
  LegendElement,
  LegendItem,
  LineController,
  LineElement,
  LinearScale,
  LogarithmicScale,
  PointElement,
  ScatterDataPoint,
  TimeScale,
  Title,
  Tooltip,
  TooltipModel,
  TooltipPositionerFunction
} from "chart.js";
import { LogLevel, log } from "../../src/log";
import { ThemeName, belowSm, chartTheme, getActiveTheme, onThemeChange, themeColors, typeScale } from "../../src/theme/tokens";
import { DataPoint } from "./model";

const TOOLTIP_ID = "pewpew-chart-tooltip";

function hideTooltipElement (): void {
  const el = document.getElementById(TOOLTIP_ID);
  if (el) {
    el.style.opacity = "0";
  }
}

/**
 * Hides the page tooltip when a chart is destroyed. Chart.js only hides it through the external
 * handler on mouse-out, so a tooltip open while a chart is rebuilt (the controller redraws while a
 * running test is polled) would otherwise stay on screen.
 */
export const externalTooltipPlugin = { id: "pewpewExternalTooltip", beforeDestroy: hideTooltipElement };

/** Tooltip anchor that follows the pointer, as the line charts in the Perf QA dashboards do */
declare module "chart.js" {
  interface TooltipPositionerMap {
    cursor: TooltipPositionerFunction<ChartType>;
  }
}
/** Dashed vertical rule through the hovered time, drawn above the datasets while a tooltip is open. */
export const crosshairPlugin = {
  id: "pewpewCrosshair",
  afterDatasetsDraw (chart: Chart): void {
    const active = chart.tooltip?.getActiveElements?.() ?? [];
    const x = active[0]?.element?.x;
    if (!active.length || typeof x !== "number" || !Number.isFinite(x)) {
      return;
    }
    const { ctx, chartArea } = chart;
    if (x < chartArea.left || x > chartArea.right) {
      return;
    }
    const color = themeColors[getActiveTheme()]["ink-300"];
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.strokeStyle = color;
    ctx.moveTo(x, chartArea.top);
    ctx.lineTo(x, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  }
};

/** Charts narrower than this (a phone, or one column of the compare view on a phone) get the narrow axis settings. */
export const NARROW_CHART_WIDTH = 480;
interface TickSettings { maxTicksLimit?: number; maxRotation?: number; fontSize?: number }
/** Narrow axes: fewer, larger, unrotated ticks, so the labels neither overlap nor shrink out of reach. */
export const NARROW_TICKS: Readonly<Record<"x" | "y", TickSettings>> = {
  x: { maxTicksLimit: 4, maxRotation: 0, fontSize: 12 },
  y: { maxTicksLimit: 5, fontSize: 12 }
};
interface TickOptions { maxTicksLimit?: number; maxRotation?: number; font?: { size?: number } }
/** Each chart's own (wide) tick settings, and whether the narrow settings are applied right now. */
interface TickState { saved: Partial<Record<"x" | "y", TickSettings>>; narrow: boolean }
const tickState = new WeakMap<Chart, TickState>();

/** True on a phone (viewport below the sm breakpoint). Desktop windows never get the narrow ticks. */
function isPhoneViewport (): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(belowSm).matches;
  } catch {
    return false;
  }
}

type TickScales = Partial<Record<"x" | "y", { ticks?: TickOptions }>>;

function snapshotTicks (scales: TickScales): Partial<Record<"x" | "y", TickSettings>> {
  const saved: Partial<Record<"x" | "y", TickSettings>> = {};
  for (const axis of ["x", "y"] as const) {
    const ticks = scales[axis]?.ticks;
    saved[axis] = { maxTicksLimit: ticks?.maxTicksLimit, maxRotation: ticks?.maxRotation, fontSize: ticks?.font?.size };
  }
  return saved;
}

/**
 * Switches the x and y ticks to NARROW_TICKS while on a phone and the chart is narrower than
 * NARROW_CHART_WIDTH, and back to the chart's own settings when that stops being true. Checks before
 * every update, resizes included, but only writes the tick options when the narrow state flips, so
 * changes made to a wide chart's ticks are left alone.
 */
export const responsiveTicksPlugin = {
  id: "pewpewResponsiveTicks",
  beforeUpdate (chart: Chart): void {
    const scales = chart.config?.options?.scales as TickScales | undefined;
    if (!scales) {
      return;
    }
    let state = tickState.get(chart);
    if (!state) {
      state = { saved: {}, narrow: false };
      tickState.set(chart, state);
    }
    const narrow = chart.width > 0 && chart.width < NARROW_CHART_WIDTH && isPhoneViewport();
    if (narrow === state.narrow) {
      return;
    }
    state.narrow = narrow;
    if (narrow) {
      // Snapshot right before going narrow, so changes made while wide come back afterwards
      state.saved = snapshotTicks(scales);
    }
    for (const axis of ["x", "y"] as const) {
      const scale = scales[axis];
      if (!scale) {
        continue;
      }
      const settings = narrow ? { ...state.saved[axis], ...NARROW_TICKS[axis] } : state.saved[axis] ?? {};
      const ticks: TickOptions = scale.ticks ?? {};
      ticks.maxTicksLimit = settings.maxTicksLimit;
      ticks.maxRotation = settings.maxRotation;
      ticks.font = { ...ticks.font, size: settings.fontSize };
      scale.ticks = ticks;
    }
  }
};

/** One series' value at a clicked time */
export interface ChartPointRow { label: string; value: string; color: string }
/** What a click on a chart reports. TestResults shows it in an overlay (ChartPointOverlay). */
export interface ChartPointDetails { title: string; yLabel?: string; rows: ChartPointRow[] }
export const CHART_POINT_EVENT = "pewpew-chart-point";

/**
 * Builds the details for the time a click landed on: every visible series with a value there, largest
 * first, formatted by the chart's own tooltip label callback so units match the tooltip.
 */
export function chartPointDetails (chart: Chart, nativeEvent: Event): ChartPointDetails | undefined {
  const elements = chart.getElementsAtEventForMode(nativeEvent, "index", { intersect: false }, false);
  if (elements.length === 0) {
    return undefined;
  }
  const labelCallback = chart.options.plugins?.tooltip?.callbacks?.label as ((context: unknown) => string | string[]) | undefined;
  const rows: (ChartPointRow & { sort: number })[] = [];
  let time: number | undefined;
  for (const { datasetIndex, index } of elements) {
    if (!chart.isDatasetVisible(datasetIndex)) {
      continue;
    }
    const dataset = chart.data.datasets[datasetIndex] as ChartDataset<"line"> & { borderColor?: string };
    const raw = dataset.data[index] as { x: number | Date; y: number } | null | undefined;
    if (!raw || raw.y === null || raw.y === undefined || Number.isNaN(raw.y)) {
      continue;
    }
    time ??= new Date(raw.x).getTime();
    const text = labelCallback
      ? [labelCallback({
          chart, dataset, datasetIndex, dataIndex: index, raw, parsed: raw, label: "",
          // Chart.js passes the y scale's label to tooltip callbacks, and some (RTT, totalCalls) read only this
          formattedValue: chart.scales?.y?.getLabelForValue(raw.y) ?? raw.y.toLocaleString()
        })].flat().join(" ")
      : `${dataset.label}: ${raw.y.toLocaleString()}`;
    const split = text.lastIndexOf(": ");
    rows.push({
      label: split > 0 ? text.slice(0, split) : (dataset.label ?? ""),
      value: split > 0 ? text.slice(split + 2) : text,
      color: String(dataset.borderColor ?? ""),
      sort: raw.y
    });
  }
  if (rows.length === 0) {
    return undefined;
  }
  rows.sort((a, b) => b.sort - a.sort);
  const yTitle = (chart.options.scales?.y as { title?: { text?: string } } | undefined)?.title?.text;
  return {
    title: time === undefined ? "" : new Date(time).toLocaleString(),
    yLabel: yTitle,
    rows: rows.map(({ label, value, color }) => ({ label, value, color }))
  };
}

/** Click on the plot: tell the page (the overlay listens), so no chart needs its own onClick. */
export const clickDetailsPlugin = {
  id: "pewpewClickDetails",
  afterEvent (chart: Chart, args: { event: ChartEvent, inChartArea: boolean }): void {
    if (args.event.type !== "click" || !args.inChartArea || !args.event.native) {
      return;
    }
    const detail = chartPointDetails(chart, args.event.native);
    if (detail) {
      window.dispatchEvent(new CustomEvent<ChartPointDetails>(CHART_POINT_EVENT, { detail }));
    }
  }
};

// https://www.chartjs.org/docs/latest/getting-started/integration.html#bundlers-webpack-rollup-etc
Chart.register(
  Filler,
  LineElement,
  PointElement,
  LineController,
  LinearScale,
  LogarithmicScale,
  TimeScale,
  Legend,
  Title,
  Tooltip,
  externalTooltipPlugin,
  crosshairPlugin,
  clickDetailsPlugin,
  responsiveTicksPlugin
);
if (Tooltip.positioners) {
  Tooltip.positioners.cursor = (_items, eventPosition) => eventPosition;
}
if (Chart.defaults?.plugins?.tooltip) {
  Chart.defaults.plugins.tooltip.position = "cursor";
}

/**
 * Chart palettes come from the Quala tokens (src/theme/tokens.ts) and follow the light/dark theme,
 * so charts take a palette name rather than a color list.
 */
export type PaletteName = "series" | "errors";
/** Categorical Quala series, also used for per-agent / per-host / per-test charts */
export const mergeAgentColors: PaletteName = "series";
/** Warm Quala colors for error and non-2xx charts */
export const errorColors: PaletteName = "errors";

const AXIS_FONT_SIZE = typeScale.axis.size;

type PaintSpec =[palette: PaletteName, index: number, alpha: string];

/**
 * Dataset colors from the active theme's palette. The spec is kept on the dataset (`qualaColor`) so
 * restyleCharts can re-color it when the theme changes.
 */
export function paint (palette: PaletteName, index: number, alpha: string, theme?: ThemeName) {
  const paletteColors = chartTheme(theme)[palette];
  const borderColor = paletteColors[index % paletteColors.length];
  const qualaColor: PaintSpec = [palette, index, alpha];
  return { borderColor, backgroundColor: borderColor + alpha, qualaColor };
}

/** Axis rules from the Quala mockup: muted tick labels, border-colored gridlines, no axis lines, no vertical gridlines */
function applyChartDefaults (theme: ThemeName = getActiveTheme()): void {
  const { text, grid, fontFamily } = chartTheme(theme);
  Chart.defaults.color = text;
  Chart.defaults.borderColor = grid;
  Chart.defaults.font = { ...Chart.defaults.font, family: fontFamily };
  // Cartesian scale defaults (the typing is the union of every scale type, radial included)
  const scale = Chart.defaults.scale as { border?: { display?: boolean } } | undefined;
  if (scale) {
    scale.border = { ...scale.border, display: false };
  }
  const time = Chart.defaults.scales?.time;
  if (time) {
    time.grid = { ...time.grid, display: false };
  }
}
applyChartDefaults();

/** Re-colors every chart on the page for a theme. Runs on each theme switch. */
export function restyleCharts (theme: ThemeName): void {
  applyChartDefaults(theme);
  for (const chart of Object.values(Chart.instances || {})) {
    for (const dataset of chart.data.datasets as { qualaColor?: PaintSpec }[]) {
      if (dataset.qualaColor) {
        const [palette, index, alpha] = dataset.qualaColor;
        Object.assign(dataset, paint(palette, index, alpha, theme));
      }
    }
    chart.update("none");
  }
}
onThemeChange(restyleCharts);

/**
 * Stacked area line chart of request counts per endpoint over time.
 * Also used (with mergeAgentColors palette) for Request Count by Host/Agent
 * when data is pre-grouped by the caller.
 */
export function requestCountByEndpoint (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][], colorPalette: PaletteName = "series"): Chart {
  Chart.getChart(el)?.destroy();
  const datasets = allEndpoints.map(([endpointLabel, dataPoints], index) => {
    const data = dataPoints.map(dp => ({
      x: dp.time,
      y: Number(dp.rttHistogram.getTotalCount())
    }));

    return {
      label: endpointLabel,
      data,
      ...paint(colorPalette, index, "DD"),
      fill: "origin",
      cubicInterpolationMode: "monotone" as const,
      borderWidth: 1.75,
      pointRadius: 0,
      order: index
    };
  });

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      scales: {
        y: {
          type: "linear",
          stacked: true,
          beginAtZero: true,
          ticks: {
            precision: 0,
            autoSkip: true,
            maxTicksLimit: 8,
            font: { size: AXIS_FONT_SIZE }
          }
        },
        x: {
          type: "time",
          time: { unit: "minute", displayFormats: { minute: "HH:mm" } },
          ticks: { autoSkip: true, maxTicksLimit: 8, stepSize: 15, font: { size: AXIS_FONT_SIZE } }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            label: (context) => `${shorten(context.dataset.label)}: ${(context.parsed.y || 0).toLocaleString()}`
          }
        }
      }
    }
  }) as unknown as Chart;
}

/**
 * Stacked area line chart of request counts per agent over time.
 * Accepts pre-computed plain { time, count } series — no WASM reads in caller.
 */
export function requestCountByAgentSeries (
  el: HTMLCanvasElement,
  agentSeries: [string, { time: Date; count: number }[]][],
  colorPalette: PaletteName = mergeAgentColors
): Chart {
  Chart.getChart(el)?.destroy();
  const datasets = agentSeries.map(([label, points], index) => {
    return {
      label,
      data: points.map(p => ({ x: p.time, y: p.count })),
      ...paint(colorPalette, index, "DD"),
      fill: "origin",
      cubicInterpolationMode: "monotone" as const,
      borderWidth: 1.75,
      pointRadius: 0,
      order: index
    };
  });

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      scales: {
        y: {
          type: "linear",
          stacked: true,
          beginAtZero: true,
          ticks: { precision: 0, autoSkip: true, maxTicksLimit: 8, font: { size: AXIS_FONT_SIZE } }
        },
        x: {
          type: "time",
          time: { unit: "minute", displayFormats: { minute: "HH:mm" } },
          ticks: { autoSkip: true, maxTicksLimit: 8, stepSize: 15, font: { size: AXIS_FONT_SIZE } }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            label: (context) => `${shorten(context.dataset.label)}: ${(context.parsed.y || 0).toLocaleString()}`
          }
        }
      }
    }
  }) as unknown as Chart;
}

export function RTT (el: HTMLCanvasElement, dataPoints: DataPoint[]): Chart {
  Chart.getChart(el)?.destroy();
  const MICROS_TO_MS = 1000;
  const datasets = [
    "avg",
    "min",
    "max",
    "std",
    90,
    95,
    99
  ].map((type, i) => {
    let label: string;
    // It's a ScatterDataPoint but thanks to chartjs-adapter-date-fns it will date Dates as well as numbers
    let data: (Omit<ScatterDataPoint, "x"> & { x: Date | number })[];
    if (type === "avg") {
      label = "Avg";
      data = dataPoints.map((dp) => ({
        x: dp.time,
        y: dp.rttHistogram.getTotalCount()
          ? Math.round(dp.rttHistogram.getMean()) / MICROS_TO_MS
          : NaN
      }));

    } else if (type === "min") {
      label = "Min";
      data = dataPoints.map((dp) => ({
        x: dp.time,
        y: dp.rttHistogram.getTotalCount()
          ? Number(dp.rttHistogram.getMinNonZeroValue()) / MICROS_TO_MS
          : NaN
      }));

    } else if (type === "max") {
      label = "Max";
      data = dataPoints.map((dp) => ({
        x: dp.time,
        y: dp.rttHistogram.getTotalCount()
          ? Number(dp.rttHistogram.getMaxValue()) / MICROS_TO_MS
          : NaN
      }));

    } else if (type === "std") {
      label = "Std Dev";
      data = dataPoints.map((dp) => ({
        x: dp.time,
        y: dp.rttHistogram.getTotalCount()
          ? Math.round(dp.rttHistogram.getStdDeviation()) / MICROS_TO_MS
          : NaN
      }));
    } else if (typeof type === "number") {
      label = type + "th PCTL";
      data = dataPoints.map((dp) => ({
        x: dp.time,
        y: dp.rttHistogram.getTotalCount()
          ? Number(dp.rttHistogram.getValueAtPercentile(type)) / MICROS_TO_MS
          : NaN
      }));
    } else {
      throw new Error("Unexpected value when generating RTT chart");
    }
    return {
      label,
      ...paint("series", i, "46"),
      borderWidth: 1.75,
      data,
      hidden: type === "std"
    };
  });

  let chartType: "linear" | "logarithmic" = "linear";
  dataPoints.forEach((dp) => {
    const shouldBeLogarithmic =
      dp.rttHistogram.getTotalCount() &&
      Number(dp.rttHistogram.getMaxValue()) >
        dp.rttHistogram.getMean() + 5 * dp.rttHistogram.getStdDeviation();
    if (shouldBeLogarithmic) {
      chartType = "logarithmic";
    }
  });

  // https://www.chartjs.org/docs/latest/getting-started/v3-migration.html
  const mainChart = new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      scales: {
        y: {
          type: chartType,
          title: {
            display: true,
            text: "RTT"
          },
          ticks: {
            callback: (v: any) => v + "ms",
            autoSkip: true
          }
        },
        x: {
          type: "time",
          time: {
            unit: "second"
          },
          ticks: {
            autoSkip: true
          }
        }
      },
      plugins: {
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          callbacks: {
            label: ({ formattedValue }) => formattedValue + "ms"
          }
        }
      }
    },
    plugins: [
      {
        id: "afterBuildTicksLogrithmicFix",
        beforeUpdate (chart: Chart) {
          const config = chart.options?.scales?.y;
          if (config) {
            config.afterBuildTicks = config.type === "logarithmic" ? afterBuildTicks : undefined;
          }
        }
      }
    ]
  });
  return mainChart as any as Chart;
}

class ChartDataSets {
  public dataSets = new Map<
    string,
    [Map<Date, number>, ChartDataset]
  >();
  public dates = new Set<Date>();

  public setPoint (
    key: string,
    x: Date,
    y: number,
    datasetParams: any = {}
  ) {
    this.dates.add(x);
    if (!this.dataSets.has(key)) {
      this.dataSets.set(key, [new Map(), datasetParams]);
    }
    this.dataSets.get(key)![0].set(x, y);
  }

  public getDataSets (): ChartDataset[] {
    const ret: ChartDataset[] = [];
    const sortedEntries = [...this.dataSets.entries()].sort(([a], [b]) => {
      if (a < b) {
        return -1;
      } else if (b < a) {
        return 1;
      } else {
        return 0;
      }
    });
    for (const [label, [points, datasetParams]] of sortedEntries) {
      const data = [];
      for (const x of this.dates) {
        const y = points.get(x) || 0;
        data.push({ x, y });
      }
      const dataset = { label, data, ...paint("series", ret.length, "46"), borderWidth: 1.75 };
      ret.push(Object.assign(datasetParams, dataset));
    }
    return ret;
  }
}

export function totalCalls (el: HTMLCanvasElement, dataPoints: DataPoint[]): Chart {
  Chart.getChart(el)?.destroy();
  const chartDataSets = new ChartDataSets();
  for (const dp of dataPoints) {
    const x = dp.time;
    const statusCounts = Object.entries(dp.statusCounts).map(
      ([k, v]) => [k + " count", v] as [string, number]
    );
    const pairs = [...statusCounts, ...Object.entries(dp.testErrors)];
    for (const [key, count] of pairs) {
      chartDataSets.setPoint(key, x, count);
    }
    chartDataSets.setPoint(
      "total calls",
      x,
      Number(dp.rttHistogram.getTotalCount()),
      { fill: false }
    );
  }
  const datasets = chartDataSets.getDataSets();
  // https://www.chartjs.org/docs/latest/getting-started/v3-migration.html
  const totalChart = new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      scales: {
        y: {
          type: "linear",
          ticks: {
            precision: 0,
            autoSkip: true
          },
          title: {
            display: true,
            text: "Count"
          }
        },
        x: {
          type: "time",
          time: {
            unit: "second"
          },
          ticks: {
            autoSkip: true
          }
        }
      },
      plugins: {
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          callbacks: {
            label: ({ datasetIndex, formattedValue: yLabel }) => {
              const { label } = datasets[datasetIndex || 0];
              const status = label ? parseInt(label.slice(0, 3), 10) : NaN;
              if (!isNaN(status)) {
                return `${yLabel} HTTP ${status}s`;
              } else if (label && label.startsWith("total")) {
                return `${yLabel} ${label.toLowerCase()}`;
              } else {
                return `${yLabel} ${label}`;
              }
            }
          }
        }
      }
    }
  });
  return totalChart;
}

// Default logartihmic graph y axis ticks overlap and do not look good.
// This function is applied to the chart config, and modifies the y axis ticks after the chart is created.
const afterBuildTicks = (chart: any) => {
  // Sets the max amount of ticks for the y-axis, may not be actual number of ticks displayed
  const maxTicks = Math.floor(Math.sqrt(chart.height));
  // Finds the max value to go to
  const maxLog = Math.log(chart.ticks[0]);
  // Gets minimum distance between two points
  const minLogSeparation = maxLog / maxTicks;

  const myTicks: number[] = [];
  let currLog = -Infinity;
  chart.ticks.reverse().forEach((tick: number) => {
    // Makes sure value is greater than 0
    const newLog = Math.max(0, Math.log(tick));
    // If distance between points is greater than min separation, add it to the ticks
    if (newLog - currLog > minLogSeparation) {
      myTicks.push(tick);
      currLog = newLog;
    }
  });
  // Sets chart ticks to modified ticks
  chart.ticks = myTicks;
};

// Quad Panel Charts for polished dashboard
export function medianDurationChart (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][]): Chart {
  Chart.getChart(el)?.destroy();
  const MICROS_TO_MS = 1000;
  const datasets = allEndpoints.map(([endpointLabel, dataPoints], index) => {
    const data = dataPoints.map(dp => ({
      x: dp.time,
      y: dp.rttHistogram.getTotalCount()
        ? Number(dp.rttHistogram.getValueAtPercentile(50)) / MICROS_TO_MS
        : Number.NaN
    }));

    return {
      label: endpointLabel,
      data,
      ...paint("series", index, "80"),
      fill: false,
      tension: 0.4,
      borderWidth: 1.75,
      pointRadius: isolatedSampleRadius,
      pointHoverRadius: 6,
      pointHoverBorderWidth: 2
    };
  });

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: {
        mode: "index",
        intersect: false
      },
      scales: {
        y: {
          type: "linear",
          beginAtZero: true,
          ticks: {
            callback: (v: any) => v + "ms",
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: AXIS_FONT_SIZE }
          }
        },
        x: {
          type: "time",
          time: {
            unit: "minute",
            displayFormats: {
              minute: "HH:mm"
            }
          },
          ticks: {
            autoSkip: true,
            maxTicksLimit: 6,
            stepSize: 15,
            font: { size: AXIS_FONT_SIZE }
          }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          position: "cursor",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items: any) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x);
                return date.toLocaleString();
              }
              return "";
            },
            label: (context) => `${shorten(context.dataset.label)}: ${(context.parsed.y || 0).toFixed(2)}ms (median)`
          }
        }
      }
    }
  }) as any as Chart;
}

export function worst5PercentChart (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][]): Chart {
  Chart.getChart(el)?.destroy();
  const MICROS_TO_MS = 1000;
  const datasets = allEndpoints.map(([endpointLabel, dataPoints], index) => {
    const data = dataPoints.map(dp => ({
      x: dp.time,
      y: dp.rttHistogram.getTotalCount()
        ? Number(dp.rttHistogram.getValueAtPercentile(95)) / MICROS_TO_MS
        : NaN
    }));

    return {
      label: endpointLabel,
      data,
      ...paint("series", index, "80"),
      fill: false,
      tension: 0.4,
      borderWidth: 1.75,
      pointRadius: isolatedSampleRadius,
      pointHoverRadius: 6,
      pointHoverBorderWidth: 2
    };
  });

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: {
        mode: "index",
        intersect: false
      },
      scales: {
        y: {
          type: "linear",
          beginAtZero: true,
          ticks: {
            callback: (v: any) => v + "ms",
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: AXIS_FONT_SIZE }
          }
        },
        x: {
          type: "time",
          time: {
            unit: "minute",
            displayFormats: {
              minute: "HH:mm"
            }
          },
          ticks: {
            autoSkip: true,
            maxTicksLimit: 6,
            stepSize: 15,
            font: { size: AXIS_FONT_SIZE }
          }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          position: "cursor",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items: any) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x);
                return date.toLocaleString();
              }
              return "";
            },
            label: (context) => `${shorten(context.dataset.label)}: ${(context.parsed.y || 0).toFixed(2)}ms (p95)`
          }
        }
      }
    }
  }) as any as Chart;
}

export function error5xxChart (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][]): Chart {
  Chart.getChart(el)?.destroy();
  // Build datasets - one for each status code + endpoint combination
  const datasets: any[] = [];
  let colorIndex = 0;

  for (const [endpointLabel, dataPoints] of allEndpoints) {
    // Collect all unique 5xx status codes for this endpoint
    const statusCodesSet = new Set<string>();
    for (const dp of dataPoints) {
      for (const status of Object.keys(dp.statusCounts)) {
        if (status.startsWith("5")) {
          statusCodesSet.add(status);
        }
      }
    }

    // Create a dataset for each status code
    for (const statusCode of Array.from(statusCodesSet).sort()) {
      const data = dataPoints.map(dp => {
        const count = dp.statusCounts[statusCode] || 0;
        return { x: dp.time, y: count };
      });

      datasets.push({
        label: `${statusCode} ${endpointLabel}`,
        data,
        ...paint(errorColors, colorIndex, "DD"),
        fill: "origin",
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 1.75,
        pointRadius: 0,
        pointHoverRadius: 6,
        pointHoverBorderWidth: 2
      });

      colorIndex++;
    }
  }

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: {
        mode: "index",
        intersect: false
      },
      scales: {
        y: {
          type: "linear",
          stacked: true,
          beginAtZero: true,
          ticks: {
            precision: 0,
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: AXIS_FONT_SIZE }
          }
        },
        x: {
          type: "time",
          time: {
            unit: "minute",
            displayFormats: {
              minute: "HH:mm"
            }
          },
          ticks: {
            autoSkip: true,
            maxTicksLimit: 6,
            stepSize: 15,
            font: { size: AXIS_FONT_SIZE }
          }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          position: "cursor",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items: any) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x);
                return date.toLocaleString();
              }
              return "";
            },
            label: (context) => `${shorten(context.dataset.label)}: ${context.parsed.y || 0}`
          }
        }
      }
    }
  }) as any as Chart;
}

/** Lowest HTTP status code counted on the "All Errors" chart (4xx client and 5xx server errors). */
const MIN_ERROR_STATUS = 400;

/**
 * Whether a `statusCounts` key is an HTTP error status (>= 400).
 * Keys are strings from the results file. Anything that is not a whole number
 * (empty, "abc", "4xx", "404.5") is not treated as an HTTP error.
 */
export function isErrorStatus (status: string): boolean {
  if (!/^\d+$/.test(status)) {
    return false;
  }
  return Number(status) >= MIN_ERROR_STATUS;
}

/**
 * Request failures from pewpew's `testErrors` that the "All Errors" chart plots, as
 * [message prefix, series name]. The prefixes must match the `Display` impl for
 * `RecoverableError` in pewpew's src/error.rs:
 *   BodyErr(e) => "body error: {e}"
 *   ConnectionErr(_, e) => "connection error: `{e}`"
 * Left out on purpose: ProviderDelay ("endpoint was delayed waiting for provider ...") is a
 * throttling warning, not a failed request, and ExecutingExpression is a config/script error.
 * Timeouts never reach `testErrors`; src/stats.rs counts them in `requestTimeouts` instead.
 */
const REQUEST_FAILURE_PREFIXES = [
  ["connection error: ", "Connection errors"],
  ["body error: ", "Body errors"]
] as const;

/** Series name for a kind of request failure on the "All Errors" chart. */
export type RequestFailureKind = typeof REQUEST_FAILURE_PREFIXES[number][1];

/** Series name on the "All Errors" chart for request timeouts, from `requestTimeouts`. */
export const TIMEOUTS_SERIES = "Timeouts";

/**
 * The kind of request failure a `testErrors` message is, or undefined when it should not be
 * plotted as an error (provider delays, expression errors, anything unrecognized).
 */
export function requestFailureKind (testError: string): RequestFailureKind | undefined {
  return REQUEST_FAILURE_PREFIXES.find(([prefix]) => testError.startsWith(prefix))?.[1];
}

/** Total `testErrors` count of one kind of request failure in a data point. Older results files may have no `testErrors`. */
export function requestFailureCount (dp: DataPoint, kind: RequestFailureKind): number {
  let count = 0;
  for (const [testError, errorCount] of Object.entries(dp.testErrors || {})) {
    if (requestFailureKind(testError) === kind) {
      count += errorCount;
    }
  }
  return count;
}

export function allErrorsChart (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][]): Chart {
  Chart.getChart(el)?.destroy();
  // Build datasets - one per endpoint for each error status code and kind of request failure
  const datasets: any[] = [];
  let colorIndex = 0;

  for (const [endpointLabel, dataPoints] of allEndpoints) {
    // Find which error (>= 400) status codes and request failures this endpoint has
    const statusCodesSet = new Set<string>();
    const failureKinds = new Set<RequestFailureKind>();
    let hasTimeouts = false;
    for (const dp of dataPoints) {
      for (const status of Object.keys(dp.statusCounts)) {
        if (isErrorStatus(status)) {
          statusCodesSet.add(status);
        }
      }
      for (const testError of Object.keys(dp.testErrors || {})) {
        const kind = requestFailureKind(testError);
        if (kind) {
          failureKinds.add(kind);
        }
      }
      if (dp.requestTimeouts > 0) {
        hasTimeouts = true;
      }
    }

    // One series per error status code, then one per kind of request failure
    const series: [string, (dp: DataPoint) => number][] = [];
    for (const statusCode of Array.from(statusCodesSet).sort()) {
      series.push([statusCode, (dp) => dp.statusCounts[statusCode] || 0]);
    }
    for (const [, kind] of REQUEST_FAILURE_PREFIXES) {
      if (failureKinds.has(kind)) {
        series.push([kind, (dp) => requestFailureCount(dp, kind)]);
      }
    }
    if (hasTimeouts) {
      series.push([TIMEOUTS_SERIES, (dp) => dp.requestTimeouts]);
    }

    // Create a dataset for each series
    for (const [seriesName, countAt] of series) {
      const data = dataPoints.map(dp => ({ x: dp.time, y: countAt(dp) }));

      datasets.push({
        label: `${seriesName} ${endpointLabel}`,
        data,
        ...paint(errorColors, colorIndex, "DD"),
        fill: "origin",
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 1.75,
        pointRadius: 0,
        pointHoverRadius: 6,
        pointHoverBorderWidth: 2
      });

      colorIndex++;
    }
  }

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  return new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      maintainAspectRatio: false,
      interaction: {
        mode: "index",
        intersect: false
      },
      scales: {
        y: {
          type: "linear",
          stacked: true,
          beginAtZero: true,
          ticks: {
            precision: 0,
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: AXIS_FONT_SIZE }
          }
        },
        x: {
          type: "time",
          time: {
            unit: "minute",
            displayFormats: {
              minute: "HH:mm"
            }
          },
          ticks: {
            autoSkip: true,
            maxTicksLimit: 6,
            stepSize: 15,
            font: { size: AXIS_FONT_SIZE }
          }
        }
      },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "index",
          intersect: false,
          position: "cursor",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items: any) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x);
                return date.toLocaleString();
              }
              return "";
            },
            label: (context) => `${shorten(context.dataset.label)}: ${context.parsed.y || 0}`
          }
        }
      }
    }
  }) as any as Chart;
}


/** Most datasets a tooltip lists. The rest are summed up in the footer. */
const MAX_TOOLTIP_ROWS = 12;

interface TooltipRow { chart: Chart, parsed: { y: number | null }, datasetIndex: number }

const tooltipValue = (item: TooltipRow): number => item.parsed.y || 0;

/** How many non-zero rows the row limit hid, per chart, written by tooltipRowFilter for tooltipFooter. */
const hiddenTooltipRows = new WeakMap<Chart, number>();

/**
 * Tooltip filter that hides datasets with nothing at the hovered time and keeps only the
 * MAX_TOOLTIP_ROWS largest. Chart.js runs the filter before itemSort, so the rank is computed here.
 * O(n^2) in the number of datasets, which is a few dozen at most.
 */
export const tooltipRowFilter = (item: TooltipRow, index: number, items: TooltipRow[]): boolean => {
  if (index === 0) {
    const nonZero = items.filter((other) => tooltipValue(other) > 0).length;
    hiddenTooltipRows.set(item.chart, Math.max(0, nonZero - MAX_TOOLTIP_ROWS));
  }
  const value = tooltipValue(item);
  if (!(value > 0)) {
    return false;
  }
  let rank = 0;
  for (const other of items) {
    const otherValue = tooltipValue(other);
    if (otherValue > value || (otherValue === value && other.datasetIndex < item.datasetIndex)) {
      rank++;
      if (rank >= MAX_TOOLTIP_ROWS) {
        return false;
      }
    }
  }
  return true;
};

export const tooltipRowSort = (a: TooltipRow, b: TooltipRow): number =>
  tooltipValue(b) - tooltipValue(a) || a.datasetIndex - b.datasetIndex;

/** Footer line saying how many non-zero datasets the row limit hid. */
export const tooltipFooter = (items: TooltipRow[]): string => {
  const hidden = items.length > 0 ? hiddenTooltipRows.get(items[0].chart) || 0 : 0;
  return hidden > 0 ? `and ${hidden} more` : "";
};

const URL_LABEL = /^(.*?)(https?:\/\/[^/\s]+)(\/\S*)?(.*)$/;

/**
 * Builds a function that shortens dataset labels for the tooltip. When every label is on the same
 * host, the scheme and host are dropped: they take most of a line and the legend already shows them.
 * Otherwise labels are left as they are, scheme included, so http and https variants of one host
 * stay distinguishable. Labels that are not URLs come back unchanged.
 */
export function tooltipLabelShortener (labels: (string | undefined)[]): (label: string | undefined) => string {
  const hosts = new Set<string>();
  for (const label of labels) {
    const match = label?.match(URL_LABEL);
    if (match) {
      hosts.add(match[2]);
    }
  }
  const dropHost = hosts.size === 1;
  return (label) => {
    const match = label?.match(URL_LABEL);
    if (!label || !match) {
      return label || "";
    }
    const [, prefix, host, path = "", rest] = match;
    const shortHost = dropHost && path ? "" : host;
    return `${prefix}${shortHost}${path}${rest}`;
  };
}

const TOOLTIP_MAX_WIDTH = 520;
const TOOLTIP_OFFSET = 12;
const TOOLTIP_VIEWPORT_MARGIN = 8;

function getTooltipElement (): HTMLDivElement {
  let el = document.getElementById(TOOLTIP_ID) as HTMLDivElement | null;
  if (!el) {
    el = document.createElement("div");
    el.id = TOOLTIP_ID;
    Object.assign(el.style, {
      position: "absolute",
      top: "0",
      left: "0",
      zIndex: "1000",
      pointerEvents: "none",
      // Quala tooltip: inverse colors, follows the theme through the CSS variables
      background: "var(--inverse-bg)",
      color: "var(--inverse-fg)",
      borderRadius: "6px",
      boxShadow: "var(--shadow-2)",
      padding: "8px 10px",
      fontFamily: "var(--font)",
      fontSize: "12px",
      lineHeight: "1.4",
      fontVariantNumeric: "tabular-nums",
      boxSizing: "border-box", // the viewport limits below must include the padding
      overflowWrap: "anywhere",
      overflow: "hidden",
      opacity: "0",
      transition: "opacity 0.1s"
    } as Partial<CSSStyleDeclaration>);
    document.body.appendChild(el);
  }
  return el;
}

function tooltipRow (text: string, labelColors?: { backgroundColor: unknown, borderColor: unknown }): HTMLDivElement {
  const row = document.createElement("div");
  Object.assign(row.style, { display: "flex", gap: "6px", alignItems: "baseline", marginTop: "3px" });
  if (labelColors) {
    const swatch = document.createElement("span");
    Object.assign(swatch.style, {
      flex: "none",
      width: "10px",
      height: "10px",
      display: "inline-block",
      background: String(labelColors.backgroundColor),
      border: `1px solid ${String(labelColors.borderColor)}`
    });
    row.appendChild(swatch);
  }
  const span = document.createElement("span");
  span.textContent = text;
  row.appendChild(span);
  return row;
}

/**
 * Renders the tooltip as an HTML element on the page instead of on the canvas. A canvas tooltip is
 * clipped at the chart's edge, so a tooltip listing many endpoints could never be read. The element
 * sits beside the hovered point and is kept inside the viewport; the chart's own callbacks still
 * decide the title, rows and footer text.
 */
export function externalTooltipHandler ({ chart, tooltip }: { chart: Chart, tooltip: TooltipModel<"line"> }): void {
  const el = getTooltipElement();
  if (tooltip.opacity === 0) {
    el.style.opacity = "0";
    return;
  }
  el.replaceChildren();
  const title = tooltip.title.join(" ");
  if (title) {
    const titleEl = document.createElement("div");
    Object.assign(titleEl.style, { fontWeight: "bold", marginBottom: "6px" });
    titleEl.textContent = title;
    el.appendChild(titleEl);
  }
  const rows = tooltip.body.map((item, i) => el.appendChild(tooltipRow(item.lines.join(" "), tooltip.labelColors[i])));
  if (tooltip.body.length === 0) {
    const emptyRow = tooltipRow("no data");
    emptyRow.style.opacity = "0.7";
    el.appendChild(emptyRow);
  }
  const footerEl = tooltipRow(tooltip.footer.join(" "));
  Object.assign(footerEl.style, { marginTop: "6px", opacity: "0.8" });
  if (footerEl.textContent) {
    el.appendChild(footerEl);
  }

  const viewWidth = document.documentElement.clientWidth;
  const viewHeight = document.documentElement.clientHeight;
  const maxHeight = Math.max(0, viewHeight - 2 * TOOLTIP_VIEWPORT_MARGIN);
  el.style.maxWidth = `${Math.min(TOOLTIP_MAX_WIDTH, viewWidth - 2 * TOOLTIP_VIEWPORT_MARGIN)}px`;
  el.style.maxHeight = `${maxHeight}px`;
  el.style.opacity = "1";
  // Wrapped labels on a short screen can make the rows taller than the viewport. Nothing can scroll a
  // hover tooltip, so drop rows from the bottom until it fits and count them with the hidden rows.
  let hidden = hiddenTooltipRows.get(chart) || 0;
  while (rows.length > 1 && el.scrollHeight > el.clientHeight) {
    rows.pop()!.remove();
    hidden++;
    footerEl.textContent = `and ${hidden} more`;
    if (!footerEl.isConnected) {
      el.appendChild(footerEl);
    }
  }
  const rect = chart.canvas.getBoundingClientRect();
  const pointX = rect.left + window.scrollX + tooltip.caretX;
  const pointY = rect.top + window.scrollY + tooltip.caretY;
  const viewLeft = window.scrollX + TOOLTIP_VIEWPORT_MARGIN;
  const viewTop = window.scrollY + TOOLTIP_VIEWPORT_MARGIN;
  const viewRight = window.scrollX + viewWidth - TOOLTIP_VIEWPORT_MARGIN;
  const viewBottom = window.scrollY + viewHeight - TOOLTIP_VIEWPORT_MARGIN;
  // To the right of the point, or to the left when it does not fit there
  let left = pointX + TOOLTIP_OFFSET;
  if (left + el.offsetWidth > viewRight) {
    left = Math.max(viewLeft, pointX - TOOLTIP_OFFSET - el.offsetWidth);
  }
  // Centered on the point, pushed up or down to stay on screen
  const top = Math.min(Math.max(pointY - el.offsetHeight / 2, viewTop), Math.max(viewTop, viewBottom - el.offsetHeight));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}


/**
 * Point radius for the latency charts. Empty buckets are NaN and break the line, so a sample with no
 * neighbour on either side would be invisible; it gets a marker, everything else stays a plain line.
 * A Chart.js scriptable option, evaluated per point.
 */
export function isolatedSampleRadius (context: { dataIndex: number, dataset: { data: unknown[] } }): number {
  const data = context.dataset.data as ({ y: number } | null | undefined)[];
  const present = (index: number): boolean => {
    const value = data[index]?.y;
    return value !== undefined && !Number.isNaN(value);
  };
  if (!present(context.dataIndex)) {
    return 0;
  }
  return present(context.dataIndex - 1) || present(context.dataIndex + 1) ? 0 : 3;
}

// add a double-click handler to the chart legends
{
  let lastLegendClick: [number, number, Chart] | undefined;

  Chart.defaults.plugins.legend.onClick = function (
    _e: ChartEvent,
    legendItem: LegendItem,
    legend: LegendElement<keyof ChartTypeRegistry>
  ) {
    const chart: Chart = legend.chart;
    const datasets = chart.data.datasets!;
    let allHidden = true;
    if (legendItem.datasetIndex === undefined) {
      log("legendItem.datasetIndex was undefined. Please investigate", LogLevel.WARN, legendItem);
      return;
    }
    for (let i = 0; i < datasets.length; i++) {
      const meta = chart.getDatasetMeta(i);
      if (!meta.hidden && i !== legendItem.datasetIndex) {
        allHidden = false;
        break;
      }
    }
    if (lastLegendClick && legendItem.datasetIndex === lastLegendClick[1]
      && Date.now() - lastLegendClick[0] < 250) {
      // double click
      for (let i = 0; i < datasets.length; i++) {
        const meta = chart.getDatasetMeta(i);
        meta.hidden = i !== legendItem.datasetIndex;
      }
    } else if (allHidden) {
      for (let i = 0; i < datasets.length; i++) {
        const meta = chart.getDatasetMeta(i);
        meta.hidden = false;
      }
    } else {
      const meta = chart.getDatasetMeta(legendItem.datasetIndex);
      meta.hidden = !legendItem.hidden;
    }
    chart.update();
    // timeStamp was removed from ChartEvent, use Date.now() instead
    lastLegendClick = [Date.now(), legendItem.datasetIndex, chart];
  };
}
