import { CHART_POINT_EVENT, ChartPointDetails } from "./charts";
import React, { useEffect, useRef, useState } from "react";
import styled from "styled-components";

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 9;
  background-color: var(--scrim);
`;

const Dialog = styled.div`
  position: fixed;
  z-index: 10;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: min(92vw, 520px);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  background-color: var(--surface);
  color: var(--ink-800);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-2);
  overflow: hidden;
  text-align: left;
`;

const Header = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--border);
`;

const Title = styled.h3`
  margin: 0;
  font-size: 16px;
  color: var(--ink-900);
`;

const Subtitle = styled.div`
  margin-top: 2px;
  font-size: 12.5px;
  color: var(--ink-500);
`;

const Close = styled.button`
  flex: none;
  width: 30px;
  height: 30px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-500);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  &:hover {
    background-color: var(--hover-surface);
    color: var(--ink-900);
  }
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 4px 20px 12px;
  overflow-y: auto;
  &:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: -2px;
  }
`;

const Item = styled.li`
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 9px 0;
  border-bottom: 1px solid var(--border);
  &:last-child {
    border-bottom: none;
  }
`;

const Swatch = styled.span`
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  transform: translateY(1px);
`;

const Name = styled.span`
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--ink-700, var(--ink-800));
`;

const Value = styled.span`
  flex: none;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--ink-900);
`;

/**
 * Overlay with the values at the time a chart was clicked, like the point details overlay in the
 * Perf QA dashboards. Listens for the page event charts.ts sends, so one instance covers every chart.
 */
export const ChartPointOverlay = (): React.JSX.Element | null => {
  const [details, setDetails] = useState<ChartPointDetails | undefined>(undefined);
  const closeRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const isOpen = details !== undefined;

  useEffect(() => {
    const onPoint = (event: Event) => setDetails((event as CustomEvent<ChartPointDetails>).detail);
    window.addEventListener(CHART_POINT_EVENT, onPoint);
    return () => window.removeEventListener(CHART_POINT_EVENT, onPoint);
  }, []);

  // aria-modal: move focus into the dialog, and give it back to what had it when the dialog closes.
  // Keyed on open/closed, not on details, so a second click doesn't overwrite the saved element.
  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => previous?.focus?.();
  }, [isOpen]);

  useEffect(() => {
    if (!details) {
      return undefined;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDetails(undefined);
      } else if (event.key === "Tab" && !(event.ctrlKey || event.altKey || event.metaKey || event.isComposing)) {
        // Leave modified Tab (Ctrl/Meta+Tab switch tabs/windows) and IME composition to the browser
        // aria-modal: focus cycles between Close and the scrollable list (so arrow and Page keys can scroll
        // long series lists), never the page behind. With two stops, Tab and Shift+Tab both just toggle.
        event.preventDefault();
        (document.activeElement === closeRef.current ? listRef.current : closeRef.current)?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [details]);

  if (!details) {
    return null;
  }
  const close = () => setDetails(undefined);
  return (
    <React.Fragment>
      <Backdrop data-testid="chart-point-backdrop" onClick={close} />
      <Dialog role="dialog" aria-modal="true" aria-label="Point details" data-testid="chart-point-overlay">
        <Header>
          <div>
            <Title>{details.title || "Point Details"}</Title>
            {details.yLabel && <Subtitle>{details.yLabel} by series · {details.rows.length}</Subtitle>}
          </div>
          <Close ref={closeRef} type="button" onClick={close} aria-label="Close" title="Close">×</Close>
        </Header>
        <List ref={listRef} tabIndex={0} aria-label="Series values">
          {details.rows.map((row, i) => (
            <Item key={`${row.label}-${i}`}>
              <Swatch style={{ backgroundColor: row.color }} />
              <Name>{row.label}</Name>
              <Value>{row.value}</Value>
            </Item>
          ))}
        </List>
      </Dialog>
    </React.Fragment>
  );
};

export default ChartPointOverlay;
