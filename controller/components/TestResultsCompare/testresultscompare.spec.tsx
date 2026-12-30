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
  function MockChart () {
    return {
      destroy: vi.fn(),
      update: vi.fn(),
      data: { datasets: [] },
      getDatasetMeta: vi.fn(() => ({ hidden: false }))
    };
  }
  const chartFn: any = MockChart;
  chartFn.register = vi.fn();
  chartFn.getChart = vi.fn(() => null);
  chartFn.defaults = { plugins: { legend: {} } };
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

import { BucketId, DataPoint, ParsedFileEntry } from "../TestResults/model";
import { TestResultsCompare, mobileChartOrder, singleColumn } from ".";
import { anyRule, mediaCss, mediaRule, phoneCss, phoneRule } from "../phoneCss.testutil";
import { fireEvent, render, screen, within } from "@testing-library/react";

const makeBucketId = (method: string, url: string): BucketId => ({ method, url });

const makeDataPoint = (): DataPoint => new DataPoint({
  time: 1000,
  duration: 60,
  endTime: 1060,
  rttHistogram: "encoded",
  startTime: 1000,
  statusCounts: { "200": 5 },
  testErrors: {}
});

const makeTestData = (): ParsedFileEntry[] => [
  [makeBucketId("GET", "http://example.com/api"), [makeDataPoint()]]
];

describe("TestResultsCompare", () => {
  describe("Empty State", () => {
    it("should show placeholder message when no data is provided", () => {
      render(<TestResultsCompare baselineData={[]} comparisonData={[]} />);
      expect(screen.getByText("Select two results files to compare")).toBeInTheDocument();
    });

    it("should not render charts when no data is provided", () => {
      render(<TestResultsCompare baselineData={[]} comparisonData={[]} />);
      expect(screen.queryByText("Performance & Error Metrics Comparison")).not.toBeInTheDocument();
    });

    it("should not show merge toggle when no data is loaded", () => {
      render(<TestResultsCompare baselineData={[]} comparisonData={[]} />);
      expect(screen.queryByLabelText("Merge endpoints with different tags")).not.toBeInTheDocument();
    });

    it("should accept default label props with empty data", () => {
      render(<TestResultsCompare baselineData={[]} comparisonData={[]} />);
      expect(screen.getByText("Select two results files to compare")).toBeInTheDocument();
    });

    it("should accept custom labels with empty data", () => {
      render(
        <TestResultsCompare
          baselineData={[]}
          comparisonData={[]}
          baselineLabel="Production"
          comparisonLabel="Staging"
        />
      );
      expect(screen.getByText("Select two results files to compare")).toBeInTheDocument();
    });
  });

  describe("With data", () => {
    let baselineData: ParsedFileEntry[];
    let comparisonData: ParsedFileEntry[];

    beforeEach(() => {
      baselineData = makeTestData();
      comparisonData = makeTestData();
    });

    it("hides AI comparison when AI Analysis is not enabled", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.queryByText("AI Comparison Insights")).not.toBeInTheDocument();
      expect(screen.queryByText("🤖 AI Comparison Analysis")).not.toBeInTheDocument();
    });

    it("shows an enabled AI comparison button when AI Analysis is enabled", () => {
      // AI_ANALYSIS_ENABLED is inlined at build time in the app; under vitest it's read from process.env
      vi.stubEnv("AI_ANALYSIS_ENABLED", "true");
      try {
        render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
        expect(screen.getByText("AI Comparison Insights")).toBeInTheDocument();
        expect(screen.getByText("🤖 AI Comparison Analysis").closest("button")).not.toBeDisabled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("shows Performance Comparison heading", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByRole("heading", { name: "Performance Comparison" })).toBeInTheDocument();
    });

    it("shows Performance and Error Metrics Comparison sub-heading", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByText("Performance & Error Metrics Comparison")).toBeInTheDocument();
    });

    it("shows method filter dropdown with all methods option", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByLabelText("Filter by Method:")).toBeInTheDocument();
      expect(screen.getByRole("option", { name: "All Methods" })).toBeInTheDocument();
    });

    it("shows available methods in filter dropdown", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByRole("option", { name: "GET" })).toBeInTheDocument();
    });

    it("shows merge endpoints toggle", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByLabelText("Merge endpoints with different tags")).toBeInTheDocument();
    });

    it("merge endpoints toggle starts unchecked", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      const checkbox = screen.getByLabelText("Merge endpoints with different tags") as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
    });

    it("toggles merge endpoints when checkbox is clicked", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      const checkbox = screen.getByLabelText("Merge endpoints with different tags") as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(checkbox.checked).toBe(true);
    });

    it("shows tab navigation buttons", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByRole("button", { name: "Endpoint Comparison" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Final Results Comparison" })).toBeInTheDocument();
    });

    it("shows endpoint comparison content by default", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByText(/Per-endpoint metrics comparison/)).toBeInTheDocument();
    });

    it("filters by method when method filter changes", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      const select = screen.getByLabelText("Filter by Method:") as HTMLSelectElement;
      fireEvent.change(select, { target: { value: "GET" } });
      expect(select.value).toBe("GET");
      expect(screen.getByText("Performance Comparison")).toBeInTheDocument();
    });

    it("switches to final results tab on click", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      fireEvent.click(screen.getByText("Final Results Comparison"));
      expect(screen.getByRole("heading", { name: "Baseline" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Comparison" })).toBeInTheDocument();
    });

    it("shows FinalResultsTable column headers when on final tab", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      fireEvent.click(screen.getByText("Final Results Comparison"));
      expect(screen.getAllByText("method").length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText("p50").length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText("p95").length).toBeGreaterThanOrEqual(2);
    });

    it("shows FinalResultsTable row data when on final tab", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      fireEvent.click(screen.getByText("Final Results Comparison"));
      expect(screen.getAllByText("GET").length).toBeGreaterThanOrEqual(1);
    });

    it("shows endpoint comparison table headers", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getAllByText("Metric").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Change").length).toBeGreaterThanOrEqual(1);
    });

    it("shows custom labels in final results tab", () => {
      render(
        <TestResultsCompare
          baselineData={baselineData}
          comparisonData={comparisonData}
          baselineLabel="Production v1"
          comparisonLabel="Staging v2"
        />
      );
      fireEvent.click(screen.getByText("Final Results Comparison"));
      expect(screen.getByRole("heading", { name: "Production v1" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Staging v2" })).toBeInTheDocument();
    });

    it("shows multiple methods from both datasets in filter", () => {
      const multiMethodData: ParsedFileEntry[] = [
        [makeBucketId("GET", "http://example.com/api"), [makeDataPoint()]],
        [makeBucketId("POST", "http://example.com/data"), [makeDataPoint()]]
      ];
      render(<TestResultsCompare baselineData={multiMethodData} comparisonData={multiMethodData} />);
      expect(screen.getByRole("option", { name: "GET" })).toBeInTheDocument();
      expect(screen.getByRole("option", { name: "POST" })).toBeInTheDocument();
    });

    it("FinalResultsTable shows 7 of 14 columns selected by default", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      fireEvent.click(screen.getByText("Final Results Comparison"));
      expect(screen.getAllByText("7 of 14 columns selected").length).toBeGreaterThanOrEqual(2);
    });

    it("toggling a column in one FinalResultsTable syncs the count in both", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      fireEvent.click(screen.getByText("Final Results Comparison"));
      // Open the first table's column dropdown so its checkboxes become accessible
      const firstColumnBtn = document.getElementById("show-columns-Baseline") as HTMLElement;
      fireEvent.click(firstColumnBtn);
      // Scope to the open dropdown container and click the first (Method) checkbox
      const columnContainer = firstColumnBtn.closest(".column-select-container");
      const [methodCheckbox] = within(columnContainer!).getAllByRole("checkbox");
      fireEvent.click(methodCheckbox);
      // Both tables share the same column visibility state
      expect(screen.getAllByText("6 of 14 columns selected").length).toBeGreaterThanOrEqual(2);
    });

    it("metrics dropdown shows 5 of 9 metrics selected by default", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      expect(screen.getByText("5 of 9 metrics selected")).toBeInTheDocument();
    });

    it("toggling a metric off decrements the visible metrics count", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      // Open the metrics dropdown so its checkboxes become accessible
      const metricsBtn = screen.getByText("5 of 9 metrics selected").closest("button")!;
      fireEvent.click(metricsBtn);
      const metricsContainer = metricsBtn.closest(".metric-select-container");
      // "Calls" is the first checkbox in the metrics dropdown (initially checked)
      const [callsCheckbox] = within(metricsContainer!).getAllByRole("checkbox");
      fireEvent.click(callsCheckbox);
      expect(screen.getByText("4 of 9 metrics selected")).toBeInTheDocument();
    });

    it("toggling a metric on increments the visible metrics count", () => {
      render(<TestResultsCompare baselineData={baselineData} comparisonData={comparisonData} />);
      // Open the metrics dropdown so its checkboxes become accessible
      const metricsBtn = screen.getByText("5 of 9 metrics selected").closest("button")!;
      fireEvent.click(metricsBtn);
      const metricsContainer = metricsBtn.closest(".metric-select-container");
      // Checkboxes in order: calls(0), avg(1), min(2), max(3), stdDev(4), p50(5), p90(6), p95(7), p99(8)
      // "min" is at index 2 and is initially unchecked
      const metricCheckboxes = within(metricsContainer!).getAllByRole("checkbox");
      fireEvent.click(metricCheckboxes[2]);
      expect(screen.getByText("6 of 9 metrics selected")).toBeInTheDocument();
    });
  });

  describe("Phone layout", () => {
    const CHART_TITLES = [
      "Request Count by Endpoint", "Request Count by Host", "Request Count by File",
      "Median Duration", "Worst 5%", "5xx Errors", "All Errors"
    ];

    const slots = () => screen.getAllByTestId("compare-chart-slot");
    const phoneOrder = (slot: Element) => Number(mediaRule(singleColumn, slot).match(/order:(\d+)/)?.[1]);

    beforeEach(() => {
      render(
        <TestResultsCompare baselineData={makeTestData()} comparisonData={makeTestData()} baselineLabel="runA20261201" comparisonLabel="runB20261215" />
      );
    });

    it("orders the pairs baseline, comparison, baseline, ... for every chart", () => {
      expect(mobileChartOrder(0, "baseline")).toBe(0);
      expect(mobileChartOrder(0, "comparison")).toBe(1);
      expect(mobileChartOrder(3, "baseline")).toBe(6);
      expect(mobileChartOrder(3, "comparison")).toBe(7);
    });

    it("puts each baseline chart directly before its comparison twin on a phone", () => {
      expect(slots()).toHaveLength(CHART_TITLES.length * 2);
      // Both chart sections are grids of their own; sort each one's slots the way the phone layout does
      for (const grid of new Set(slots().map((slot) => slot.parentElement!.parentElement!))) {
        const phoneSequence = Array.from(grid.querySelectorAll("[data-testid='compare-chart-slot']"))
          .sort((a, b) => phoneOrder(a) - phoneOrder(b))
          .map((slot) => `${slot.getAttribute("data-run")} ${slot.querySelector("h3")!.textContent!.split(" - ")[1]}`);
        const titles = phoneSequence.filter((_, i) => i % 2 === 0).map((entry) => entry.replace("baseline ", ""));
        expect(phoneSequence).toEqual(titles.flatMap((title) => [`baseline ${title}`, `comparison ${title}`]));
      }
    });

    it("lets the columns drop out of the layout only once the grid stacks (768px, the single-column width)", () => {
      expect(singleColumn).toBe("(max-width: 768px)");
      const column = slots()[0].parentElement!;
      const columnClass = Array.from(column.classList).find((cls) => cls.startsWith("sc-"))!;
      const contents = new RegExp(`>\\.${columnClass}\\{display:contents;\\}`);
      expect(mediaCss(singleColumn)).toMatch(contents);
    });

    it("wraps long chart titles once stacked, where the columns no longer clip", () => {
      expect(mediaRule(singleColumn, slots()[0].querySelector("h3")!)).toContain("overflow-wrap:anywhere");
      expect(phoneCss()).not.toMatch(/display:contents/);
    });

    it("labels every chart with its run", () => {
      for (const slot of slots()) {
        const isBaseline = slot.getAttribute("data-run") === "baseline";
        expect(within(slot as HTMLElement).getByText(isBaseline ? "Baseline" : "Comparison")).toBeInTheDocument();
        expect(slot.querySelector("h3")!.textContent).toMatch(isBaseline ? /^runA20261201 - / : /^runB20261215 - /);
      }
      for (const title of CHART_TITLES) {
        expect(screen.getByText(`runA20261201 - ${title}`)).toBeInTheDocument();
        expect(screen.getByText(`runB20261215 - ${title}`)).toBeInTheDocument();
      }
    });

    it("keeps the desktop layout: a baseline column of every chart, then a comparison column", () => {
      for (const grid of new Set(slots().map((slot) => slot.parentElement!.parentElement!))) {
        const [baselineColumn, comparisonColumn] = Array.from(grid.children);
        const runs = (column: Element) => Array.from(column.children).map((slot) => slot.getAttribute("data-run"));
        expect(new Set(runs(baselineColumn))).toEqual(new Set(["baseline"]));
        expect(new Set(runs(comparisonColumn))).toEqual(new Set(["comparison"]));
        expect(runs(baselineColumn)).toHaveLength(runs(comparisonColumn).length);
      }
    });

    it("gives legend entries and column options a 40px touch target on a phone", () => {
      fireEvent.click(screen.getByText("Final Results Comparison"));
      fireEvent.click(document.getElementById("show-columns-runA20261201")!);
      const option = screen.getAllByText("Hostname")[0];
      expect(phoneRule(option)).toContain("min-height:40px");
    });

    it("scrolls wide tables inside their container", () => {
      const containerRules = anyRule(screen.getAllByRole("table")[0].parentElement!);
      expect(containerRules).toContain("overflow-x:auto");
      expect(containerRules).toContain("max-width:100%");
    });
  });
});
