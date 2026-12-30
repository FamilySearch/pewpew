vi.mock("@fs/hdr-histogram-wasm", () => {
  function makeHist () {
    return {
      getTotalCount: vi.fn(() => 100),
      getMean: vi.fn(() => 1000),
      getMaxValue: vi.fn(() => 2000),
      getMinNonZeroValue: vi.fn(() => 500),
      getStdDeviation: vi.fn(() => 100),
      getValueAtPercentile: vi.fn(() => 1500),
      add: vi.fn(),
      free: vi.fn(),
      clone: vi.fn(makeHist)
    };
  }
  return { HDRHistogram: vi.fn(makeHist) };
});
vi.mock("chart.js", () => {
  function MockChart (_el: unknown, config?: { data?: unknown }) {
    return {
      destroy: vi.fn(),
      update: vi.fn(),
      data: config?.data ?? { datasets: [] },
      getDatasetMeta: vi.fn(() => ({ hidden: false }))
    };
  }
  const chartFn: any = MockChart;
  chartFn.register = vi.fn();
  chartFn.getChart = vi.fn(() => null);
  chartFn.defaults = { plugins: { legend: {} }, font: {}, scale: { border: {} }, scales: { time: { grid: {} } } };
  chartFn.instances = {};
  return {
    Chart: chartFn,
    Filler: {},
    Legend: {},
    LegendElement: {},
    LegendItem: {},
    LineController: {},
    LineElement: {},
    LinearScale: {},
    LogarithmicScale: {},
    PointElement: {},
    TimeScale: {},
    Title: {},
    Tooltip: {}
  };
});

import { CHART_POINT_EVENT, NARROW_CHART_WIDTH, NARROW_TICKS, RTT, allErrorsChart, chartPointDetails, clickDetailsPlugin, crosshairPlugin, error5xxChart, errorColors, externalTooltipHandler, externalTooltipPlugin, isErrorStatus, isolatedSampleRadius, medianDurationChart, mergeAgentColors, paint, requestFailureCount, requestFailureKind, responsiveTicksPlugin, restyleCharts, tooltipFooter, tooltipLabelShortener, tooltipRowFilter, tooltipRowSort, totalCalls, worst5PercentChart } from "./charts";
import { belowSm, darkColors, errorPalettes, lightColors, seriesPalettes, setTheme, typeScale } from "../../src/theme/tokens";
import { Chart } from "chart.js";
import { DataPoint } from "./model";

const BASE_DP = {
  time: 1000,
  duration: 60,
  endTime: 1060,
  rttHistogram: "base64string",
  startTime: 1000,
  statusCounts: { "200": 5 },
  testErrors: {}
};

function makeDP (overrides: any = {}): DataPoint {
  return new DataPoint({ ...BASE_DP, ...overrides });
}

describe("charts", () => {
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    canvas = document.createElement("canvas");
  });

  describe("Quala palettes", () => {
    afterEach(() => {
      document.documentElement.removeAttribute("data-theme");
      (Chart as any).instances = {};
    });

    it("paints from the light series palette by default and wraps around", () => {
      document.documentElement.setAttribute("data-theme", "light");
      expect(paint(mergeAgentColors, 0, "DD")).toEqual({
        borderColor: seriesPalettes.light[0],
        backgroundColor: seriesPalettes.light[0] + "DD",
        qualaColor: ["series", 0, "DD"]
      });
      expect(paint("series", seriesPalettes.light.length, "").borderColor).toBe(seriesPalettes.light[0]);
    });

    it("paints errors from the dark error palette in dark mode", () => {
      document.documentElement.setAttribute("data-theme", "dark");
      expect(paint(errorColors, 1, "80").borderColor).toBe(errorPalettes.dark[1]);
    });

    it("applies the Quala axis rules to the Chart.js defaults", () => {
      restyleCharts("light");
      expect(Chart.defaults.color).toBe(lightColors["ink-500"]);
      expect(Chart.defaults.borderColor).toBe(lightColors.border);
      expect((Chart.defaults as any).scale.border.display).toBe(false);
      expect((Chart.defaults as any).scales.time.grid.display).toBe(false);
    });

    it("re-colors existing charts when the theme changes", () => {
      const update = vi.fn();
      const themed = { ...paint("series", 2, "46", "light"), label: "themed" };
      const plain = { label: "plain", borderColor: "#123456" };
      (Chart as any).instances = { 0: { data: { datasets: [themed, plain] }, update } };
      setTheme("dark");
      expect(themed.borderColor).toBe(seriesPalettes.dark[2]);
      expect(themed.backgroundColor).toBe(seriesPalettes.dark[2] + "46");
      expect(plain.borderColor).toBe("#123456");
      expect(Chart.defaults.color).toBe(darkColors["ink-500"]);
      expect(update).toHaveBeenCalledWith("none");
    });
  });

  describe("RTT", () => {
    it("returns a chart for a single data point", () => {
      const chart = RTT(canvas, [makeDP()]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for multiple data points", () => {
      const chart = RTT(canvas, [makeDP({ time: 1000 }), makeDP({ time: 2000 })]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty data points", () => {
      const chart = RTT(canvas, []);
      expect(chart).toBeDefined();
    });

    it("handles zero getTotalCount by using NaN for data values", () => {
      const dp = makeDP();
      (dp.rttHistogram.getTotalCount as any).mockReturnValue(0);
      const chart = RTT(canvas, [dp]);
      expect(chart).toBeDefined();
    });

    it("uses linear scale when max does not exceed mean plus five standard deviations", () => {
      const dp = makeDP();
      (dp.rttHistogram.getMaxValue as any).mockReturnValue(1400);
      const chart = RTT(canvas, [dp]);
      expect(chart).toBeDefined();
    });
  });

  describe("totalCalls", () => {
    it("returns a chart for data points with status counts", () => {
      const chart = totalCalls(canvas, [makeDP({ statusCounts: { "200": 10, "500": 2 } })]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for data points with test errors", () => {
      const chart = totalCalls(canvas, [makeDP({ testErrors: { "timeout": 3 } })]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for multiple data points", () => {
      const chart = totalCalls(canvas, [makeDP({ time: 1000 }), makeDP({ time: 2000 })]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty data points", () => {
      const chart = totalCalls(canvas, []);
      expect(chart).toBeDefined();
    });
  });

  describe("medianDurationChart", () => {
    it("returns a chart for a single endpoint", () => {
      const chart = medianDurationChart(canvas, [["GET /api", [makeDP()]]]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for multiple endpoints", () => {
      const chart = medianDurationChart(canvas, [
        ["GET /api", [makeDP()]],
        ["POST /api", [makeDP()]]
      ]);
      expect(chart).toBeDefined();
    });

    it("handles zero getTotalCount", () => {
      const dp = makeDP();
      (dp.rttHistogram.getTotalCount as any).mockReturnValue(0);
      const chart = medianDurationChart(canvas, [["GET /api", [dp]]]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty endpoints", () => {
      const chart = medianDurationChart(canvas, []);
      expect(chart).toBeDefined();
    });
  });

  describe("worst5PercentChart", () => {
    it("returns a chart for a single endpoint", () => {
      const chart = worst5PercentChart(canvas, [["GET /api", [makeDP()]]]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for multiple endpoints with multiple data points", () => {
      const chart = worst5PercentChart(canvas, [
        ["GET /api", [makeDP({ time: 1000 }), makeDP({ time: 2000 })]],
        ["POST /api", [makeDP()]]
      ]);
      expect(chart).toBeDefined();
    });

    it("handles zero getTotalCount", () => {
      const dp = makeDP();
      (dp.rttHistogram.getTotalCount as any).mockReturnValue(0);
      const chart = worst5PercentChart(canvas, [["GET /api", [dp]]]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty endpoints", () => {
      const chart = worst5PercentChart(canvas, []);
      expect(chart).toBeDefined();
    });
  });

  describe("error5xxChart", () => {
    it("returns a chart for data points with 5xx status codes", () => {
      const chart = error5xxChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "200": 5, "500": 2, "503": 1 } })]]
      ]);
      expect(chart).toBeDefined();
    });

    it("produces no datasets when no 5xx codes are present", () => {
      const chart = error5xxChart(canvas, [["GET /api", [makeDP()]]]);
      expect(chart).toBeDefined();
    });

    it("handles multiple endpoints with mixed status codes", () => {
      const chart = error5xxChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "500": 3 } })]],
        ["POST /api", [makeDP({ statusCounts: { "200": 5 } })]]
      ]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty endpoints", () => {
      const chart = error5xxChart(canvas, []);
      expect(chart).toBeDefined();
    });
  });

  describe("allErrorsChart", () => {
    it("returns a chart for data points with non-200 status codes", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "200": 5, "404": 2, "500": 1 } })]]
      ]);
      expect(chart).toBeDefined();
    });

    it("produces no datasets when only 200 codes are present", () => {
      const chart = allErrorsChart(canvas, [["GET /api", [makeDP()]]]);
      expect(chart).toBeDefined();
    });

    it("handles multiple endpoints with error codes", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "404": 1 } })]],
        ["POST /api", [makeDP({ statusCounts: { "500": 2 } })]]
      ]);
      expect(chart).toBeDefined();
    });

    it("returns a chart for empty endpoints", () => {
      const chart = allErrorsChart(canvas, []);
      expect(chart).toBeDefined();
    });

    it("plots only 4xx and 5xx statuses, leaving out 2xx successes and 3xx redirects", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "200": 5, "201": 1, "204": 2, "301": 1, "302": 1, "304": 3, "400": 1, "404": 2, "500": 1, "503": 4 } })]]
      ]);
      const labels = chart.data.datasets.map((dataset) => dataset.label);
      expect(labels).toEqual(["400 GET /api", "404 GET /api", "500 GET /api", "503 GET /api"]);
    });

    it("produces no datasets when only 2xx and 3xx codes are present", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: { "200": 5, "204": 2, "302": 1 } })]],
        ["POST /api", [makeDP({ statusCounts: { "201": 3, "307": 1 } })]]
      ]);
      expect(chart.data.datasets).toEqual([]);
    });

    it("plots the error counts for each data point of the endpoint", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [
          makeDP({ time: 1000, statusCounts: { "204": 2, "404": 1 } }),
          makeDP({ time: 1060, statusCounts: { "204": 5 } })
        ]]
      ]);
      expect(chart.data.datasets).toHaveLength(1);
      expect(chart.data.datasets[0].data).toEqual([{ x: new Date(1000 * 1000), y: 1 }, { x: new Date(1060 * 1000), y: 0 }]);
    });
  });

  describe("allErrorsChart request failures", () => {
    const CONNECTION_REFUSED = "connection error: `error trying to connect: tcp connect error: Connection refused (os error 111)`";
    const CONNECTION_CLOSED = "connection error: `connection closed before message completed`";
    const BODY_ERROR = "body error: error reading a body from connection";
    const PROVIDER_DELAY = "endpoint was delayed waiting for provider `sessionId`";
    const EXPRESSION_ERROR = "indexing into json. Path was `response.body.id` at line 1 column 1";

    it("shows a test with only connection failures instead of an empty chart", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ statusCounts: {}, testErrors: { [CONNECTION_REFUSED]: 7 } })]]
      ]);
      expect(chart.data.datasets.map((dataset) => dataset.label)).toEqual(["Connection errors GET /api"]);
      expect(chart.data.datasets[0].data).toEqual([{ x: new Date(1000 * 1000), y: 7 }]);
    });

    it("groups connection and body errors into one series each and adds timeouts after the status codes", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({
          statusCounts: { "200": 5, "503": 1 },
          testErrors: { [CONNECTION_REFUSED]: 2, [CONNECTION_CLOSED]: 3, [BODY_ERROR]: 1 },
          requestTimeouts: 4
        })]]
      ]);
      expect(chart.data.datasets.map((dataset) => dataset.label))
        .toEqual(["503 GET /api", "Connection errors GET /api", "Body errors GET /api", "Timeouts GET /api"]);
      expect(chart.data.datasets.map((dataset) => (dataset.data[0] as any).y)).toEqual([1, 5, 1, 4]);
    });

    it("leaves out provider delays and expression errors", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [makeDP({ testErrors: { [PROVIDER_DELAY]: 75, [EXPRESSION_ERROR]: 2 } })]]
      ]);
      expect(chart.data.datasets).toEqual([]);
    });

    it("sums each kind per time bucket and plots zero for buckets without it", () => {
      const chart = allErrorsChart(canvas, [
        ["GET /api", [
          makeDP({ time: 1000, testErrors: { [CONNECTION_REFUSED]: 2, [CONNECTION_CLOSED]: 1, [PROVIDER_DELAY]: 9 } }),
          makeDP({ time: 1060, testErrors: {}, requestTimeouts: 3 }),
          makeDP({ time: 1120, testErrors: { [CONNECTION_CLOSED]: 4 }, requestTimeouts: 1 })
        ]],
        ["POST /api", [makeDP({ time: 1000, testErrors: { [BODY_ERROR]: 2 } })]]
      ]);
      const byLabel = Object.fromEntries(chart.data.datasets.map((dataset) => [dataset.label, dataset.data]));
      expect(Object.keys(byLabel)).toEqual(["Connection errors GET /api", "Timeouts GET /api", "Body errors POST /api"]);
      expect(byLabel["Connection errors GET /api"]).toEqual([
        { x: new Date(1000 * 1000), y: 3 },
        { x: new Date(1060 * 1000), y: 0 },
        { x: new Date(1120 * 1000), y: 4 }
      ]);
      expect(byLabel["Timeouts GET /api"]).toEqual([
        { x: new Date(1000 * 1000), y: 0 },
        { x: new Date(1060 * 1000), y: 3 },
        { x: new Date(1120 * 1000), y: 1 }
      ]);
      expect(byLabel["Body errors POST /api"]).toEqual([{ x: new Date(1000 * 1000), y: 2 }]);
    });

    it("handles data points without testErrors or requestTimeouts from older results files", () => {
      const { testErrors: _testErrors, ...withoutTestErrors } = BASE_DP;
      const dp = new DataPoint({ ...withoutTestErrors, statusCounts: { "200": 5, "404": 1 } } as any);
      expect(dp.testErrors).toBeUndefined();
      const chart = allErrorsChart(canvas, [["GET /api", [dp]]]);
      expect(chart.data.datasets.map((dataset) => dataset.label)).toEqual(["404 GET /api"]);
    });
  });

  describe("requestFailureKind", () => {
    it("names connection and body errors", () => {
      expect(requestFailureKind("connection error: `connection closed before message completed`")).toBe("Connection errors");
      expect(requestFailureKind("body error: error reading a body from connection")).toBe("Body errors");
    });

    it("is undefined for provider delays, expression errors and other messages", () => {
      expect(requestFailureKind("endpoint was delayed waiting for provider `sessionId`")).toBeUndefined();
      expect(requestFailureKind("indexing into json. Path was `a.b` at line 1 column 1")).toBeUndefined();
      expect(requestFailureKind("request timed out")).toBeUndefined();
      expect(requestFailureKind("")).toBeUndefined();
      expect(requestFailureKind("Connection error: `x`")).toBeUndefined();
    });
  });

  describe("requestFailureCount", () => {
    it("sums the counts of every message of one kind", () => {
      const dp = makeDP({ testErrors: { "connection error: `a`": 2, "connection error: `b`": 3, "body error: c": 4 } });
      expect(requestFailureCount(dp, "Connection errors")).toBe(5);
      expect(requestFailureCount(dp, "Body errors")).toBe(4);
    });

    it("is zero when testErrors is missing", () => {
      const { testErrors: _testErrors, ...withoutTestErrors } = BASE_DP;
      expect(requestFailureCount(new DataPoint(withoutTestErrors as any), "Connection errors")).toBe(0);
    });
  });

  describe("isErrorStatus", () => {
    it("is false for 1xx, 2xx and 3xx statuses", () => {
      for (const status of ["100", "200", "201", "204", "299", "301", "302", "304", "399"]) {
        expect(isErrorStatus(status), status).toBe(false);
      }
    });

    it("is true for 4xx and 5xx statuses", () => {
      for (const status of ["400", "401", "404", "429", "499", "500", "502", "503", "599"]) {
        expect(isErrorStatus(status), status).toBe(true);
      }
    });

    it("is false for values that are not whole numbers", () => {
      for (const status of ["", " ", "abc", "4xx", "404.5", "-500", " 500", "500 ", "5e2", "NaN"]) {
        expect(isErrorStatus(status), JSON.stringify(status)).toBe(false);
      }
    });
  });
});

describe("tooltipLabelShortener", () => {
  it("drops the scheme and host when every label is on the same host", () => {
    const shorten = tooltipLabelShortener([
      "GET http://host.example.org/dz/v1/*/image.xml?session=*",
      "500 GET http://host.example.org/dz/v1/*/image_files/*/*_*.jpg?session=* [_id:4 status:500]"
    ]);
    expect(shorten("GET http://host.example.org/dz/v1/*/image.xml?session=*")).toBe("GET /dz/v1/*/image.xml?session=*");
    expect(shorten("500 GET http://host.example.org/dz/v1/*/image_files/*/*_*.jpg?session=* [_id:4 status:500]"))
      .toBe("500 GET /dz/v1/*/image_files/*/*_*.jpg?session=* [_id:4 status:500]");
  });

  it("leaves labels alone when they span several hosts", () => {
    const shorten = tooltipLabelShortener(["GET https://a.example.org/x", "GET https://b.example.org/y"]);
    expect(shorten("GET https://a.example.org/x")).toBe("GET https://a.example.org/x");
  });

  it("keeps http and https variants of one host distinguishable", () => {
    const shorten = tooltipLabelShortener(["GET http://api.example.org/x", "GET https://api.example.org/x"]);
    expect(shorten("GET http://api.example.org/x")).toBe("GET http://api.example.org/x");
    expect(shorten("GET https://api.example.org/x")).toBe("GET https://api.example.org/x");
  });

  it("keeps the host when the label has no path, such as a per-host chart", () => {
    const shorten = tooltipLabelShortener(["http://a.example.org", "http://b.example.org"]);
    expect(shorten("http://a.example.org")).toBe("http://a.example.org");
    expect(tooltipLabelShortener(["http://only.example.org"])("http://only.example.org")).toBe("http://only.example.org");
  });

  it("returns labels that are not URLs unchanged", () => {
    const shorten = tooltipLabelShortener(["agent-1", undefined, "p95"]);
    expect(shorten("agent-1")).toBe("agent-1");
    expect(shorten(undefined)).toBe("");
  });
});

describe("externalTooltipHandler", () => {
  const makeTooltip = (overrides: Record<string, unknown> = {}) => ({
    opacity: 1,
    caretX: 100,
    caretY: 50,
    title: ["Oct 28, 2026, 2:22:00 p.m."],
    body: [{ before: [], lines: ["GET /dz/v1/*/image.xml?session=*: 2,419"], after: [] }],
    labelColors: [{ backgroundColor: "#c94277", borderColor: "#c94277" }],
    footer: [],
    ...overrides
  }) as any;
  const makeChart = () => {
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => ({ left: 20, top: 30, width: 600, height: 270, right: 620, bottom: 300, x: 20, y: 30, toJSON: () => ({}) });
    document.body.appendChild(canvas);
    return { canvas } as any;
  };
  const tooltipElement = () => document.getElementById("pewpew-chart-tooltip") as HTMLDivElement;

  beforeEach(() => {
    // jsdom has no layout: give the viewport a size so the clamping has something to clamp to
    Object.defineProperty(document.documentElement, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(document.documentElement, "clientHeight", { value: 800, configurable: true });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders the title, one row per body line with its color, and the footer into a page element", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ footer: ["and 3 more"] }) });
    const el = tooltipElement();
    expect(el).not.toBeNull();
    expect(el.style.opacity).toBe("1");
    expect(el.textContent).toContain("Oct 28, 2026, 2:22:00 p.m.");
    expect(el.textContent).toContain("GET /dz/v1/*/image.xml?session=*: 2,419");
    expect(el.textContent).toContain("and 3 more");
    // swatch and text for the row, text only for the footer
    expect(el.querySelectorAll("span").length).toBe(3);
  });

  it("positions the element beside the hovered point on the page", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip() });
    const el = tooltipElement();
    // canvas left 20 + caretX 100 + 12px offset; jsdom has no layout, so the element is 0 wide and tall
    expect(el.style.left).toBe("132px");
    expect(el.style.top).toBe("80px");
  });

  /** jsdom has no layout, so give the tooltip a size for the flip and clamp branches. */
  const sizedTooltipElement = (width: number, height: number) => {
    const el = document.createElement("div");
    el.id = "pewpew-chart-tooltip";
    Object.defineProperty(el, "offsetWidth", { get: () => width });
    Object.defineProperty(el, "offsetHeight", { get: () => height });
    document.body.appendChild(el);
    return el;
  };

  it("flips to the left of the point when it would run past the right edge of the viewport", () => {
    const el = sizedTooltipElement(300, 100);
    // point at page x 920 in a 1000px viewport: 932 + 300 does not fit, so 920 - 12 - 300
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ caretX: 900 }) });
    expect(el.style.left).toBe("608px");
  });

  it("is pushed up from the bottom edge and down from the top edge instead of running off screen", () => {
    const el = sizedTooltipElement(300, 200);
    // point at page y 790 in an 800px viewport: centered would start at 690, clamped to 800 - 8 - 200
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ caretY: 760 }) });
    expect(el.style.top).toBe("592px");
    // point at page y 80: centered would start at -20, clamped to the 8px margin
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ caretY: 50 }) });
    expect(el.style.top).toBe("8px");
  });

  it("hides the element when the tooltip is not active and reuses it on the next hover", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip() });
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ opacity: 0 }) });
    expect(tooltipElement().style.opacity).toBe("0");
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip() });
    expect(document.querySelectorAll("#pewpew-chart-tooltip").length).toBe(1);
    expect(tooltipElement().style.opacity).toBe("1");
  });

  it("shows a 'no data' row when every dataset was filtered out", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ body: [], labelColors: [] }) });
    expect(tooltipElement().textContent).toContain("no data");
  });

  it("is hidden by the plugin when a chart is destroyed", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip() });
    expect(tooltipElement().style.opacity).toBe("1");
    externalTooltipPlugin.beforeDestroy();
    expect(tooltipElement().style.opacity).toBe("0");
    // nothing to hide is fine too
    document.body.innerHTML = "";
    expect(() => externalTooltipPlugin.beforeDestroy()).not.toThrow();
  });

  it("sets a max height from the viewport so the element can never extend past the screen", () => {
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip() });
    expect(tooltipElement().style.maxHeight).toBe("784px"); // 800 - 2 * 8 margin
    expect(tooltipElement().style.overflow).toBe("hidden");
    expect(tooltipElement().style.boxSizing).toBe("border-box");
  });

  it("drops rows from the bottom until the tooltip fits the viewport and counts them in the footer", () => {
    // jsdom has no layout, so give the element a fake content height of 100px per child
    const el = document.createElement("div");
    el.id = "pewpew-chart-tooltip";
    Object.defineProperty(el, "scrollHeight", { get: () => el.children.length * 100 });
    Object.defineProperty(el, "clientHeight", { get: () => Math.min(el.children.length * 100, 234) });
    document.body.appendChild(el);
    Object.defineProperty(document.documentElement, "clientHeight", { value: 250, configurable: true });
    const body = ["one: 3", "two: 2", "three: 1"].map((line) => ({ before: [], lines: [line], after: [] }));
    const labelColors = body.map(() => ({ backgroundColor: "#000", borderColor: "#000" }));
    externalTooltipHandler({ chart: makeChart(), tooltip: makeTooltip({ body, labelColors }) });
    // title + 3 rows is 400px against a 234px budget: two rows go, the footer reports them
    expect(el.textContent).toContain("one: 3");
    expect(el.textContent).not.toContain("two: 2");
    expect(el.textContent).not.toContain("three: 1");
    expect(el.textContent).toContain("and 2 more");
  });
});

describe("tooltip row limit", () => {
  const chart = {} as any;
  const rows = (values: number[]) => values.map((y, datasetIndex) => ({ chart, parsed: { y }, datasetIndex }));
  const visible = (items: ReturnType<typeof rows>) => items.filter((item, i) => tooltipRowFilter(item, i, items));

  it("hides zero and NaN rows", () => {
    const items = rows([5, 0, NaN, 3]);
    expect(visible(items).map((item) => item.datasetIndex)).toEqual([0, 3]);
    expect(tooltipFooter(visible(items))).toBe("");
  });

  it("keeps only the 12 largest rows and reports the rest in the footer", () => {
    const items = rows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const kept = visible(items);
    expect(kept).toHaveLength(12);
    expect(kept.map((item) => item.parsed.y)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(tooltipFooter(kept)).toBe("and 3 more");
  });

  it("breaks ties by dataset order so exactly 12 rows survive", () => {
    const items = rows(new Array(14).fill(7));
    const kept = visible(items);
    expect(kept.map((item) => item.datasetIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(tooltipFooter(kept)).toBe("and 2 more");
  });

  it("sorts rows by value descending, then by dataset order", () => {
    const sorted = rows([2, 9, 9, 5]).sort(tooltipRowSort);
    expect(sorted.map((item) => item.datasetIndex)).toEqual([1, 2, 3, 0]);
  });

  it("reports no footer when there are no rows", () => {
    expect(tooltipFooter([])).toBe("");
  });
});

describe("isolatedSampleRadius", () => {
  const context = (data: ({ y: number } | null)[], dataIndex: number) => ({ dataIndex, dataset: { data } });
  const point = (y: number) => ({ y });

  it("gives a marker to a sample with gaps on both sides and none to one on a line", () => {
    expect(isolatedSampleRadius(context([point(NaN), point(5), point(NaN)], 1))).toBe(3);
    expect(isolatedSampleRadius(context([point(4), point(5), point(NaN)], 1))).toBe(0);
    expect(isolatedSampleRadius(context([point(NaN), point(5), point(6)], 1))).toBe(0);
  });

  it("treats the ends of the series as gaps", () => {
    expect(isolatedSampleRadius(context([point(5)], 0))).toBe(3);
    expect(isolatedSampleRadius(context([point(5), point(6)], 0))).toBe(0);
  });

  it("draws nothing for an empty bucket", () => {
    expect(isolatedSampleRadius(context([point(NaN)], 0))).toBe(0);
    expect(isolatedSampleRadius(context([null, point(1)], 0))).toBe(0);
  });
});

describe("crosshair and click details", () => {
  const makeChart = (active: unknown[]) => {
    const ctx = { save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), setLineDash: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), lineWidth: 0, strokeStyle: "" };
    return {
      ctx,
      chartArea: { left: 10, right: 200, top: 5, bottom: 100 },
      options: { color: "#000" },
      tooltip: { getActiveElements: () => active }
    } as any;
  };

  it("draws a dashed vertical line at the hovered x", () => {
    const chart = makeChart([{ element: { x: 50 } }]);
    crosshairPlugin.afterDatasetsDraw(chart);
    expect(chart.ctx.setLineDash).toHaveBeenCalledWith([4, 4]);
    expect(chart.ctx.moveTo).toHaveBeenCalledWith(50, 5);
    expect(chart.ctx.lineTo).toHaveBeenCalledWith(50, 100);
  });

  it("draws nothing without a hovered point or outside the plot", () => {
    const none = makeChart([]);
    crosshairPlugin.afterDatasetsDraw(none);
    expect(none.ctx.stroke).not.toHaveBeenCalled();
    const outside = makeChart([{ element: { x: 500 } }]);
    crosshairPlugin.afterDatasetsDraw(outside);
    expect(outside.ctx.stroke).not.toHaveBeenCalled();
  });

  const detailChart = () => ({
    getElementsAtEventForMode: () => [{ datasetIndex: 0, index: 1 }, { datasetIndex: 1, index: 1 }, { datasetIndex: 2, index: 1 }],
    isDatasetVisible: (i: number) => i !== 2,
    data: {
      datasets: [
        { label: "GET /a", borderColor: "#111", data: [{ x: 1000, y: 1 }, { x: 2000, y: 5 }] },
        { label: "GET /b", borderColor: "#222", data: [{ x: 1000, y: 1 }, { x: 2000, y: 9 }] },
        { label: "hidden", borderColor: "#333", data: [{ x: 1000, y: 1 }, { x: 2000, y: 99 }] }
      ]
    },
    options: {
      plugins: { tooltip: { callbacks: { label: (c: any) => `${c.dataset.label}: ${c.parsed.y}ms` } } },
      scales: { y: { title: { text: "RTT" } } }
    }
  }) as any;

  it("lists visible series at the clicked time, largest first, in tooltip units", () => {
    const details = chartPointDetails(detailChart(), new Event("click"));
    expect(details?.yLabel).toBe("RTT");
    expect(details?.rows).toEqual([
      { label: "GET /b", value: "9ms", color: "#222" },
      { label: "GET /a", value: "5ms", color: "#111" }
    ]);
  });

  it("passes formattedValue to label callbacks that read only it", () => {
    const chart = detailChart();
    chart.options.plugins.tooltip.callbacks.label = ({ formattedValue }: { formattedValue: string }) => formattedValue + "ms";
    chart.scales = { y: { getLabelForValue: (value: number) => value.toLocaleString() } };
    const details = chartPointDetails(chart, new Event("click"));
    expect(details?.rows.map((row) => row.value)).toEqual(["9ms", "5ms"]);
  });

  it("tells the page about a click inside the plot", () => {
    const listener = vi.fn();
    window.addEventListener(CHART_POINT_EVENT, listener);
    clickDetailsPlugin.afterEvent(detailChart(), { event: { type: "click", native: new Event("click") } as any, inChartArea: true });
    clickDetailsPlugin.afterEvent(detailChart(), { event: { type: "mousemove", native: new Event("mousemove") } as any, inChartArea: true });
    clickDetailsPlugin.afterEvent(detailChart(), { event: { type: "click", native: new Event("click") } as any, inChartArea: false });
    window.removeEventListener(CHART_POINT_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("responsiveTicksPlugin", () => {
  const originalMatchMedia = window.matchMedia;
  const setPhone = (phone: boolean) => {
    window.matchMedia = vi.fn((query: string) => ({ matches: phone && query === belowSm })) as any;
  };
  beforeEach(() => setPhone(true));
  afterEach(() => { window.matchMedia = originalMatchMedia; });

  // The endpoint charts' own tick settings (medianDurationChart and friends)
  const endpointChart = (width: number): any => ({
    width,
    config: {
      options: {
        scales: {
          x: { ticks: { autoSkip: true, maxTicksLimit: 6, font: { size: 11 } } },
          y: { ticks: { autoSkip: true, maxTicksLimit: 6, font: { size: 11 } } }
        }
      }
    }
  });

  it("uses fewer, larger, unrotated ticks on a phone-width chart", () => {
    const chart = endpointChart(343);
    responsiveTicksPlugin.beforeUpdate(chart);
    const { x, y } = chart.config.options.scales;
    expect(x.ticks).toMatchObject({ maxTicksLimit: 4, maxRotation: 0, font: { size: 12 }, autoSkip: true });
    expect(y.ticks).toMatchObject({ maxTicksLimit: 5, font: { size: 12 }, autoSkip: true });
    expect(NARROW_TICKS.x.fontSize).toBeGreaterThan(typeScale.axis.size);
  });

  it("keeps the chart's own ticks on a wide chart", () => {
    const chart = endpointChart(NARROW_CHART_WIDTH);
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toEqual({ autoSkip: true, maxTicksLimit: 6, font: { size: 11 } });
    expect(chart.config.options.scales.y.ticks).toMatchObject({ maxTicksLimit: 6, font: { size: 11 } });
  });

  it("restores the chart's own ticks when a narrow chart widens", () => {
    const chart = endpointChart(320);
    responsiveTicksPlugin.beforeUpdate(chart);
    chart.width = 900;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 6, maxRotation: undefined, font: { size: 11 } });
    chart.width = 320;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 4, maxRotation: 0, font: { size: 12 } });
  });

  it("leaves tick changes made to a wide chart between updates alone", () => {
    setPhone(false);
    const chart = endpointChart(900);
    responsiveTicksPlugin.beforeUpdate(chart);
    chart.config.options.scales.x.ticks.maxTicksLimit = 10;
    chart.config.options.scales.y.ticks.font = { size: 14 };
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 10, font: { size: 11 } });
    expect(chart.config.options.scales.y.ticks).toMatchObject({ maxTicksLimit: 6, font: { size: 14 } });
  });

  it("restores changes made while wide after a narrow spell", () => {
    const chart = endpointChart(900);
    responsiveTicksPlugin.beforeUpdate(chart);
    chart.config.options.scales.x.ticks.maxTicksLimit = 10;
    chart.width = 320;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 4, maxRotation: 0, font: { size: 12 } });
    chart.width = 900;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 10, font: { size: 11 } });
  });

  it("keeps desktop charts unchanged even when a chart is narrow (two compare columns in a small window)", () => {
    setPhone(false);
    const chart = endpointChart(343);
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toEqual({ autoSkip: true, maxTicksLimit: 6, font: { size: 11 } });
    window.matchMedia = undefined as any;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 6, font: { size: 11 } });
    window.matchMedia = (() => { throw new Error("no matchMedia"); }) as any;
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 6, font: { size: 11 } });
  });

  it("leaves an unsized chart (not laid out yet) alone", () => {
    const chart = endpointChart(0);
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 6, font: { size: 11 } });
  });

  it("adds narrow ticks to a chart that set none (RTT, totalCalls) and copes with a missing axis or scales", () => {
    const chart: any = { width: 300, config: { options: { scales: { x: {} } } } };
    responsiveTicksPlugin.beforeUpdate(chart);
    expect(chart.config.options.scales.x.ticks).toMatchObject({ maxTicksLimit: 4, maxRotation: 0, font: { size: 12 } });
    expect(chart.config.options.scales.y).toBeUndefined();
    expect(() => responsiveTicksPlugin.beforeUpdate({ width: 300, config: { options: {} } } as any)).not.toThrow();
  });
});
