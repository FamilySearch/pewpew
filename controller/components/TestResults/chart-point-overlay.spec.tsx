import { CHART_POINT_EVENT, ChartPointDetails } from "./charts";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ChartPointOverlay } from "./ChartPointOverlay";
import React from "react";

const details: ChartPointDetails = {
  title: "1/15/2024, 12:00:00 PM",
  yLabel: "RTT",
  rows: [
    { label: "GET /b", value: "9ms", color: "#222" },
    { label: "GET /a", value: "5ms", color: "#111" }
  ]
};

const open = () => act(() => { window.dispatchEvent(new CustomEvent(CHART_POINT_EVENT, { detail: details })); });

describe("ChartPointOverlay", () => {
  it("renders nothing until a chart is clicked", () => {
    render(<ChartPointOverlay />);
    expect(screen.queryByTestId("chart-point-overlay")).not.toBeInTheDocument();
  });

  it("shows the time and each series value when a chart point is clicked", () => {
    render(<ChartPointOverlay />);
    open();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("1/15/2024, 12:00:00 PM")).toBeInTheDocument();
    expect(screen.getByText("GET /b")).toBeInTheDocument();
    expect(screen.getByText("9ms")).toBeInTheDocument();
  });

  it("closes from the button, the backdrop and Escape", () => {
    render(<ChartPointOverlay />);
    open();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("chart-point-overlay")).not.toBeInTheDocument();
    open();
    fireEvent.click(screen.getByTestId("chart-point-backdrop"));
    expect(screen.queryByTestId("chart-point-overlay")).not.toBeInTheDocument();
    open();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("chart-point-overlay")).not.toBeInTheDocument();
  });

  it("cycles Tab and Shift+Tab between Close and the scrollable list while open", () => {
    render(<React.Fragment><button>behind</button><ChartPointOverlay /></React.Fragment>);
    open();
    const close = screen.getByRole("button", { name: "Close" });
    const list = screen.getByRole("list", { name: "Series values" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(list).toHaveFocus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(list).toHaveFocus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(close).toHaveFocus();
    screen.getByText("behind").focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(close).toHaveFocus();
  });

  it("leaves Ctrl, Alt and Meta+Tab and IME Tab alone while open", () => {
    render(<ChartPointOverlay />);
    open();
    expect(fireEvent.keyDown(window, { key: "Tab", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "Tab", altKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "Tab", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: "Tab", isComposing: true })).toBe(true);
  });

  it("leaves Tab alone while the overlay is closed", () => {
    render(<ChartPointOverlay />);
    open();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(fireEvent.keyDown(window, { key: "Tab" })).toBe(true);
  });

  it("focuses Close on open and returns focus to the trigger on close", () => {
    render(<React.Fragment><button>trigger</button><ChartPointOverlay /></React.Fragment>);
    const trigger = screen.getByText("trigger");
    trigger.focus();
    open();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trigger).toHaveFocus();
  });
});
