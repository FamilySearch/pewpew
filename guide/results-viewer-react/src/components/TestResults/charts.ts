import {
  Chart,
  ChartDataset,
  ChartEvent,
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
  TooltipModel
} from "chart.js";
import { LogLevel, log } from "../../util/log";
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
  externalTooltipPlugin
);

// Splunk-style color palette (matching your dashboard theme)
const colors = [
  "#6a7bb4", // Purple/Blue (like Splunk GET)
  "#c94277", // Pink/Magenta (like Splunk POST)
  "#d9915b", // Orange/Gold (like Splunk Agent)
  "#4d9f9a", // Teal/Cyan (like Splunk Host)
  "#b8904b", // Brown/Gold
  "#7e5ba3", // Deep Purple
  "#d16881", // Coral Pink
  "#8fbc8f", // Green
  "#6495ed", // Cornflower Blue
  "#cd853f", // Peru
  "#ba55d3", // Medium Orchid
  "#20b2aa", // Light Sea Green
  "#ff7f50", // Coral
  "#9370db", // Medium Purple
  "#3cb371", // Medium Sea Green
  "#ff6347", // Tomato
  "#4682b4", // Steel Blue
  "#daa520", // Goldenrod
  "#dc143c", // Crimson
  "#008b8b"  // Dark Cyan
];

// Host chart color palette (teal/cyan theme)
export const hostColors = [
  "#4d9f9a", // Primary Teal
  "#5daba5", // Light Teal
  "#3d8f8a", // Dark Teal
  "#6dbdb7", // Bright Teal
  "#2d7f7a", // Deep Teal
  "#7dcdca", // Pale Teal
  "#48a9a6", // Sea Green
  "#56cac5", // Turquoise
  "#3b8371", // Forest Teal
  "#5eb3af", // Mint Teal
  "#45918c", // Slate Teal
  "#6fc1bc", // Sky Teal
  "#358d87", // Ocean Teal
  "#7fd4cf", // Aqua
  "#2e7872", // Pine Teal
  "#5fbbb5", // Lagoon
  "#409b95", // Marine Teal
  "#6dcbc5", // Seafoam
  "#327f79", // Jade
  "#5cc5bf"  // Crystal Teal
];

// Agent chart color palette (brown/gold theme)
export const agentColors = [
  "#b8904b", // Primary Gold/Brown (like Splunk agent)
  "#c9a061", // Light Gold
  "#a88040", // Dark Gold
  "#d4ad6f", // Bright Gold
  "#987030", // Deep Brown
  "#e0ba7d", // Pale Gold
  "#aa8550", // Caramel
  "#c5a870", // Sand
  "#8f6f40", // Copper Brown
  "#b59a65", // Wheat
  "#9d7f48", // Bronze
  "#cbb078", // Amber
  "#856a35", // Ochre
  "#d5b585", // Tan
  "#8a7245", // Sienna
  "#bfa070", // Biscuit
  "#967740", // Tawny
  "#cab880", // Buff
  "#7f6530", // Russet
  "#b0955f"  // Khaki
];

// Distinct multi-hue palette for the "Request Count by Agent" chart in merge view.
// Uses clearly different hues so individual agents are easy to tell apart at a glance.
export const mergeAgentColors = [
  "#4e79a7", // Blue
  "#f28e2b", // Orange
  "#e15759", // Red
  "#76b7b2", // Teal
  "#59a14f", // Green
  "#edc948", // Yellow
  "#b07aa1", // Purple
  "#ff9da7", // Pink
  "#9c755f", // Brown
  "#bab0ac"  // Grey
];

// Error chart color palette (orange/pink theme for error graphs)
export const errorColors = [
  "#ff6b6b", // Coral Red
  "#ff8c42", // Orange
  "#ffa07a", // Light Salmon
  "#ff7f50", // Coral
  "#ff4500", // Orange Red
  "#ff69b4", // Hot Pink
  "#ff6347", // Tomato
  "#ff8c94", // Light Coral Pink
  "#ffab91", // Peach
  "#ff9a76", // Salmon
  "#ff7eb3", // Pink
  "#ff9966", // Atomic Tangerine
  "#ff6f91", // Carnation Pink
  "#ff8f5e", // Burnt Sienna
  "#ff7aa2", // Blush Pink
  "#ffa160", // Sandy Brown
  "#ff8cb4", // Cherry Blossom
  "#ff9c7d", // Apricot
  "#ff79a8", // Flamingo
  "#ffb380"  // Macaroni
];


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
      background: "rgba(0, 0, 0, 0.85)",
      color: "#fff",
      borderRadius: "4px",
      padding: "10px 12px",
      font: "12px/1.4 sans-serif",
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

// Legend click handler with double-click support
let lastLegendClick: [number, number, Chart] | undefined;

export const legendClickHandler = function (
  _e: ChartEvent,
  legendItem: LegendItem,
  legend: LegendElement<keyof ChartTypeRegistry>
) {
  const chart: Chart = legend.chart;
  const datasets = chart.data.datasets!;
  let allHidden = true;
  if (legendItem.datasetIndex === undefined) {
    log("legendItem.datasetIndex was undefined. Please investigate", LogLevel.ERROR, legendItem);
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
    // double click - isolate this dataset
    for (let i = 0; i < datasets.length; i++) {
      const meta = chart.getDatasetMeta(i);
      meta.hidden = i !== legendItem.datasetIndex;
    }
  } else if (allHidden) {
    // all are hidden except clicked one, show all
    for (let i = 0; i < datasets.length; i++) {
      const meta = chart.getDatasetMeta(i);
      meta.hidden = false;
    }
  } else {
    // toggle this dataset
    const meta = chart.getDatasetMeta(legendItem.datasetIndex);
    meta.hidden = !meta.hidden;
  }
  chart.update();
  // timeStamp was removed from ChartEvent, use Date.now() instead
  lastLegendClick = [Date.now(), legendItem.datasetIndex, chart];
};

export function RTT (el: HTMLCanvasElement, dataPoints: DataPoint[]): Chart {
  Chart.getChart(el)?.destroy();
  const MICROS_TO_MS = 1000;
  const datasets = [
    50,
    95
  ].map((type, i) => {
    const borderColor = colors[i % colors.length];
    const backgroundColor = borderColor + "DD"; // High opacity for visible shading
    let label: string;
    // It's a ScatterDataPoint but thanks to chartjs-adapter-date-fns it will date Dates as well as numbers
    let data: (Omit<ScatterDataPoint, "x"> & { x: Date | number })[];

    if (typeof type === "number") {
      label = "p" + type;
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
      borderColor,
      backgroundColor,
      data,
      fill: "origin", // Each fills from origin (overlapping, not stacked)
      tension: 0.4,
      borderWidth: 2,
      pointRadius: 0,
      order: i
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
      interaction: {
        mode: "nearest",
        intersect: false,
        axis: "x"
      },
      scales: {
        y: {
          type: chartType,
          beginAtZero: true,
          stacked: false,
          title: {
            display: false
          },
          ticks: {
            callback: (v) => v + "ms",
            autoSkip: true
          }
        },
        x: {
          type: "time",
          time: {
            unit: "second"
          },
          title: {
            display: false
          },
          ticks: {
            autoSkip: true
          }
        }
      },
      plugins: {
        legend: {
          position: "bottom"
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "nearest",
          intersect: false,
          callbacks: {
            label: (context) => `${context.dataset.label}: ${context.formattedValue}ms`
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
      const borderColor = colors[ret.length % colors.length];
      const backgroundColor = borderColor + "CC"; // More opaque shading
      const dataset = { label, data, borderColor, backgroundColor };
      ret.push(Object.assign(datasetParams, dataset));
    }
    return ret;
  }
}

export function requestCountByEndpoint (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][], colorPalette: string[] = colors): Chart {
  Chart.getChart(el)?.destroy();
  // Build datasets - each endpoint gets its own area chart (NOT stacked)
  const datasets = allEndpoints.map(([endpointLabel, dataPoints], index) => {
    log(`Processing endpoint: ${endpointLabel}`, LogLevel.DEBUG, { dataPointCount: dataPoints.length });

    const data = dataPoints.map(dp => ({
      x: dp.time,
      y: Number(dp.rttHistogram.getTotalCount())
    }));

    const borderColor = colorPalette[index % colorPalette.length];
    const backgroundColor = borderColor + "DD"; // High opacity for visible shading

    return {
      label: endpointLabel,
      data,
      borderColor,
      backgroundColor,
      fill: "origin", // Fill from y=0 for stacking
      cubicInterpolationMode: "monotone" as const,
      borderWidth: 2,
      pointRadius: 0,
      order: index // Draw order
    };
  });

  log("Final datasets for overview chart", LogLevel.DEBUG, {
    count: datasets.length,
    datasets: datasets.map(ds => ({
      label: ds.label,
      dataPoints: ds.data.length,
      firstPoint: ds.data[0],
      lastPoint: ds.data[ds.data.length - 1]
    }))
  });

  const shorten = tooltipLabelShortener(datasets.map((dataset) => dataset.label));
  const totalChart = new Chart(el, {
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
          stacked: true, // STACKED - areas stack on top of each other
          beginAtZero: true,
          ticks: {
            precision: 0,
            autoSkip: true,
            maxTicksLimit: 8
          },
          title: {
            display: false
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
          title: {
            display: false
          },
          ticks: {
            autoSkip: true,
            maxTicksLimit: 8,
            stepSize: 15
          }
        }
      },
      plugins: {
        legend: {
          position: "bottom"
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
  });
  return totalChart as any as Chart;
}

/**
 * Renders a stacked line chart of request counts per agent over time.
 * Accepts pre-computed per-agent totals (plain numbers) rather than DataPoint
 * objects, so no WASM histogram cloning is needed in the caller.
 */
export function requestCountByAgentSeries (
  el: HTMLCanvasElement,
  agentSeries: [string, { time: Date; count: number }[]][],
  colorPalette: string[] = mergeAgentColors
): Chart {
  Chart.getChart(el)?.destroy();
  const datasets = agentSeries.map(([label, points], index) => {
    const borderColor = colorPalette[index % colorPalette.length];
    const backgroundColor = borderColor + "DD";
    return {
      label,
      data: points.map(p => ({ x: p.time, y: p.count })),
      borderColor,
      backgroundColor,
      fill: "origin",
      cubicInterpolationMode: "monotone" as const,
      borderWidth: 2,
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
          ticks: { precision: 0, autoSkip: true, maxTicksLimit: 8 },
          title: { display: false }
        },
        x: {
          type: "time",
          time: { unit: "minute", displayFormats: { minute: "HH:mm" } },
          title: { display: false },
          ticks: { autoSkip: true, maxTicksLimit: 8, stepSize: 15 }
        }
      },
      plugins: {
        legend: { position: "bottom" },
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
  }) as any as Chart;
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
      chartDataSets.setPoint(key, x, count, {
        fill: "origin", // Each fills from origin (overlapping)
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 2,
        pointRadius: 0
      });
    }
    chartDataSets.setPoint(
      "total calls",
      x,
      Number(dp.rttHistogram.getTotalCount()),
      {
        fill: "origin",
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 2,
        pointRadius: 0
      }
    );
  }
  const datasets = chartDataSets.getDataSets();
  // https://www.chartjs.org/docs/latest/getting-started/v3-migration.html
  const totalChart = new Chart(el, {
    type: "line",
    data: { datasets },
    options: {
      interaction: {
        mode: "nearest",
        intersect: false,
        axis: "x"
      },
      scales: {
        y: {
          type: "linear",
          stacked: false, // Overlapping, not stacked
          beginAtZero: true,
          ticks: {
            precision: 0,
            autoSkip: true
          },
          title: {
            display: false
          }
        },
        x: {
          type: "time",
          time: {
            unit: "second"
          },
          title: {
            display: false
          },
          ticks: {
            autoSkip: true
          }
        }
      },
      plugins: {
        legend: {
          position: "bottom"
        },
        tooltip: {
          enabled: false,
          external: externalTooltipHandler,
          mode: "nearest",
          intersect: false,
          callbacks: {
            label: (context) => {
              const { label } = context.dataset;
              const status = label ? parseInt(label.slice(0, 3), 10) : NaN;
              if (!isNaN(status)) {
                return `${label}: ${context.formattedValue} HTTP ${status}s`;
              } else if (label && label.startsWith("total")) {
                return `${context.formattedValue} ${label.toLowerCase()}`;
              } else {
                return `${label}: ${context.formattedValue}`;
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

// Quad Panel Charts
export function medianDurationChart (el: HTMLCanvasElement, allEndpoints: [string, DataPoint[]][]): Chart {
  Chart.getChart(el)?.destroy();
  const MICROS_TO_MS = 1000;
  const datasets = allEndpoints.map(([endpointLabel, dataPoints], index) => {
    const data = dataPoints.map(dp => ({
      x: dp.time,
      y: dp.rttHistogram.getTotalCount()
        ? Number(dp.rttHistogram.getValueAtPercentile(50)) / MICROS_TO_MS
        : NaN
    }));

    const borderColor = colors[index % colors.length];

    return {
      label: endpointLabel,
      data,
      borderColor,
      backgroundColor: borderColor + "80",
      fill: false,
      tension: 0.4,
      borderWidth: 2,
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
            callback: (v) => v + "ms",
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: 12 }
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
            font: { size: 12 }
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
          position: "nearest",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x || 0);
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

    const borderColor = colors[index % colors.length];

    return {
      label: endpointLabel,
      data,
      borderColor,
      backgroundColor: borderColor + "80",
      fill: false,
      tension: 0.4,
      borderWidth: 2,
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
            callback: (v) => v + "ms",
            autoSkip: true,
            maxTicksLimit: 6,
            font: { size: 12 }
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
            font: { size: 12 }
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
          position: "nearest",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x || 0);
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

      const borderColor = errorColors[colorIndex % errorColors.length];

      datasets.push({
        label: `${statusCode} ${endpointLabel}`,
        data,
        borderColor,
        backgroundColor: borderColor + "DD",
        fill: "origin",
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 2,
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
            font: { size: 12 }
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
            font: { size: 12 }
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
          position: "nearest",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x || 0);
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
 *   line 32: BodyErr(e) => "body error: {e}"
 *   line 33: ConnectionErr(_, e) => "connection error: `{e}`"
 * Left out on purpose: ProviderDelay (line 35, "endpoint was delayed waiting for provider ...") is a
 * throttling warning, not a failed request, and ExecutingExpression (line 34) is a config/script error.
 * Timeouts (line 36) never reach `testErrors`; src/stats.rs counts them in `requestTimeouts` instead.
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
      series.push([TIMEOUTS_SERIES, (dp) => dp.requestTimeouts || 0]);
    }

    // Create a dataset for each series
    for (const [seriesName, countAt] of series) {
      const data = dataPoints.map(dp => ({ x: dp.time, y: countAt(dp) }));

      const borderColor = errorColors[colorIndex % errorColors.length];

      datasets.push({
        label: `${seriesName} ${endpointLabel}`,
        data,
        borderColor,
        backgroundColor: borderColor + "DD",
        fill: "origin",
        cubicInterpolationMode: "monotone" as const,
        borderWidth: 2,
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
            font: { size: 12 }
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
            font: { size: 12 }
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
          position: "nearest",
          filter: tooltipRowFilter,
          itemSort: tooltipRowSort,
          callbacks: {
            footer: tooltipFooter,
            title: (items) => {
              if (items.length > 0) {
                const date = new Date(items[0].parsed.x || 0);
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

// Apply legend click handler as global default
Chart.defaults.plugins.legend.onClick = legendClickHandler;
