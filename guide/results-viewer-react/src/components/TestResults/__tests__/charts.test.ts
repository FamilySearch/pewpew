import "@testing-library/jest-dom";

// The WASM histogram is not loadable under jest; allErrorsChart only reads the status counts.
jest.mock("@fs/hdr-histogram-wasm", () => {
  class HDRHistogram {
    getTotalCount () { return BigInt(0); }
    add () { /* noop */ }
    clone () { return new HDRHistogram(); }
    free () { /* noop */ }
  }
  return { HDRHistogram };
});

import { allErrorsChart, externalTooltipHandler, externalTooltipPlugin, isErrorStatus, isolatedSampleRadius, requestFailureCount, requestFailureKind, tooltipFooter, tooltipLabelShortener, tooltipRowFilter, tooltipRowSort } from "../charts";
import { DataPoint } from "../model";

const makeDP = (
  time: number,
  statusCounts: Record<string, number>,
  testErrors: Record<string, number> = {},
  requestTimeouts?: number
): DataPoint => new DataPoint({
  time,
  duration: 60,
  endTime: time + 60,
  rttHistogram: "base64string",
  startTime: time,
  statusCounts,
  testErrors,
  requestTimeouts
});

/** A data point as parsed from an older results file without testErrors or requestTimeouts. */
const makeOldDP = (time: number, statusCounts: Record<string, number>): DataPoint => new DataPoint({
  time,
  duration: 60,
  endTime: time + 60,
  rttHistogram: "base64string",
  startTime: time,
  statusCounts
} as any);

describe("allErrorsChart", () => {
  let canvas: HTMLCanvasElement;

  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    // jsdom has no real 2d context, so Chart.js logs "can't acquire context" and skips drawing.
    // These tests only check the datasets the chart is built with.
    consoleError = jest.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  });

  afterEach(() => {
    consoleError.mockRestore();
    canvas.remove();
  });

  it("plots only 4xx and 5xx statuses, leaving out 2xx successes and 3xx redirects", () => {
    const chart = allErrorsChart(canvas, [
      ["GET /api", [makeDP(1000, { "200": 5, "201": 1, "204": 2, "301": 1, "302": 1, "304": 3, "400": 1, "404": 2, "500": 1, "503": 4 })]]
    ]);
    try {
      expect(chart.data.datasets.map((dataset) => dataset.label))
        .toEqual(["400 GET /api", "404 GET /api", "500 GET /api", "503 GET /api"]);
    } finally {
      chart.destroy();
    }
  });

  it("produces no datasets when only 2xx and 3xx codes are present", () => {
    const chart = allErrorsChart(canvas, [
      ["GET /api", [makeDP(1000, { "200": 5, "204": 2, "302": 1 })]],
      ["POST /api", [makeDP(1000, { "201": 3, "307": 1 })]]
    ]);
    try {
      expect(chart.data.datasets).toEqual([]);
    } finally {
      chart.destroy();
    }
  });

  it("plots the error counts for each data point of the endpoint", () => {
    const chart = allErrorsChart(canvas, [
      ["GET /api", [makeDP(1000, { "204": 2, "404": 1 }), makeDP(1060, { "204": 5 })]]
    ]);
    try {
      expect(chart.data.datasets).toHaveLength(1);
      expect(chart.data.datasets[0].data).toEqual([{ x: new Date(1000 * 1000), y: 1 }, { x: new Date(1060 * 1000), y: 0 }]);
    } finally {
      chart.destroy();
    }
  });
});

describe("allErrorsChart request failures", () => {
  const CONNECTION_REFUSED = "connection error: `error trying to connect: tcp connect error: Connection refused (os error 111)`";
  const CONNECTION_CLOSED = "connection error: `connection closed before message completed`";
  const BODY_ERROR = "body error: error reading a body from connection";
  const PROVIDER_DELAY = "endpoint was delayed waiting for provider `sessionId`";
  const EXPRESSION_ERROR = "indexing into json. Path was `response.body.id` at line 1 column 1";
  let canvas: HTMLCanvasElement;
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    // jsdom has no real 2d context, so Chart.js logs "can't acquire context" and skips drawing.
    consoleError = jest.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  });

  afterEach(() => {
    consoleError.mockRestore();
    canvas.remove();
  });

  const build = (allEndpoints: [string, DataPoint[]][]) => {
    const chart = allErrorsChart(canvas, allEndpoints);
    const datasets = chart.data.datasets.map(({ label, data }) => ({ label, data }));
    chart.destroy();
    return datasets;
  };

  it("shows a test with only connection failures instead of an empty chart", () => {
    const datasets = build([["GET /api", [makeDP(1000, {}, { [CONNECTION_REFUSED]: 7 })]]]);
    expect(datasets).toEqual([{ label: "Connection errors GET /api", data: [{ x: new Date(1000 * 1000), y: 7 }] }]);
  });

  it("groups connection and body errors into one series each and adds timeouts after the status codes", () => {
    const datasets = build([
      ["GET /api", [makeDP(1000, { "200": 5, "503": 1 }, { [CONNECTION_REFUSED]: 2, [CONNECTION_CLOSED]: 3, [BODY_ERROR]: 1 }, 4)]]
    ]);
    expect(datasets.map(({ label }) => label))
      .toEqual(["503 GET /api", "Connection errors GET /api", "Body errors GET /api", "Timeouts GET /api"]);
    expect(datasets.map(({ data }) => (data[0] as any).y)).toEqual([1, 5, 1, 4]);
  });

  it("leaves out provider delays and expression errors", () => {
    expect(build([["GET /api", [makeDP(1000, { "200": 5 }, { [PROVIDER_DELAY]: 75, [EXPRESSION_ERROR]: 2 })]]])).toEqual([]);
  });

  it("sums each kind per time bucket and plots zero for buckets without it", () => {
    const datasets = build([
      ["GET /api", [
        makeDP(1000, {}, { [CONNECTION_REFUSED]: 2, [CONNECTION_CLOSED]: 1, [PROVIDER_DELAY]: 9 }),
        makeDP(1060, {}, {}, 3),
        makeDP(1120, {}, { [CONNECTION_CLOSED]: 4 }, 1)
      ]],
      ["POST /api", [makeDP(1000, {}, { [BODY_ERROR]: 2 })]]
    ]);
    expect(datasets).toEqual([
      { label: "Connection errors GET /api", data: [
        { x: new Date(1000 * 1000), y: 3 },
        { x: new Date(1060 * 1000), y: 0 },
        { x: new Date(1120 * 1000), y: 4 }
      ] },
      { label: "Timeouts GET /api", data: [
        { x: new Date(1000 * 1000), y: 0 },
        { x: new Date(1060 * 1000), y: 3 },
        { x: new Date(1120 * 1000), y: 1 }
      ] },
      { label: "Body errors POST /api", data: [{ x: new Date(1000 * 1000), y: 2 }] }
    ]);
  });

  it("handles data points without testErrors or requestTimeouts from older results files", () => {
    const dp = makeOldDP(1000, { "200": 5, "404": 1 });
    expect(dp.testErrors).toBeUndefined();
    expect(build([["GET /api", [dp]]]).map(({ label }) => label)).toEqual(["404 GET /api"]);
  });
});

describe("requestFailureKind", () => {
  it("names connection and body errors", () => {
    expect(requestFailureKind("connection error: `connection closed before message completed`")).toBe("Connection errors");
    expect(requestFailureKind("body error: error reading a body from connection")).toBe("Body errors");
  });

  it.each([
    "endpoint was delayed waiting for provider `sessionId`",
    "indexing into json. Path was `a.b` at line 1 column 1",
    "request timed out",
    "",
    "Connection error: `x`"
  ])("is undefined for %j", (testError) => {
    expect(requestFailureKind(testError)).toBeUndefined();
  });
});

describe("requestFailureCount", () => {
  it("sums the counts of every message of one kind", () => {
    const dp = makeDP(1000, {}, { "connection error: `a`": 2, "connection error: `b`": 3, "body error: c": 4 });
    expect(requestFailureCount(dp, "Connection errors")).toBe(5);
    expect(requestFailureCount(dp, "Body errors")).toBe(4);
  });

  it("is zero when testErrors is missing", () => {
    expect(requestFailureCount(makeOldDP(1000, {}), "Connection errors")).toBe(0);
  });
});

describe("isErrorStatus", () => {
  it.each(["100", "200", "201", "204", "299", "301", "302", "304", "399"])("is false for %s", (status) => {
    expect(isErrorStatus(status)).toBe(false);
  });

  it.each(["400", "401", "404", "429", "499", "500", "502", "503", "599"])("is true for %s", (status) => {
    expect(isErrorStatus(status)).toBe(true);
  });

  it.each(["", " ", "abc", "4xx", "404.5", "-500", " 500", "500 ", "5e2", "NaN"])("is false for the non-numeric value %j", (status) => {
    expect(isErrorStatus(status)).toBe(false);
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
