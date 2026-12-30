import Div from "../Div";
import { belowSm } from "../../src/theme/tokens";
import styled from "styled-components";

export const FlexTable = styled(Div)`
  flex-flow: column;
  display: flex;
  flex: auto;
`;

export const Row = styled(Div)`
  display: flex;
  flex-direction: row;
  width: 100%;
`;

// The normal cells should grow and shrink the same
export const Cell = styled(Div)`
  flex: 1 1 auto;
`;
// The checkbox and button should not grow or shrink
export const SmallCell = styled(Div)`
  flex: 0 0 10%;
`;

// Quala table (mockup .tbl): surface rows, paper-2 uppercase header, border-colored row rules
export const HtmlTable = styled.table`
  color: var(--ink-800);
  border-spacing: 0;
  border-collapse: separate;
  background-color: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
  font-size: 13px;
`;

/* On a phone a wide HtmlTable scrolls sideways inside this wrapper instead of widening the page.
   The scroll lives on the wrapper so the table keeps display: table and its table semantics. */
export const HtmlTableScroll = styled.div`
  @media ${belowSm} {
    max-width: 100%;
    overflow-x: auto;
  }
`;

export const HtmlTh = styled.th`
  max-width: 150px;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
  padding: 10px 14px;
  background-color: var(--paper-2);
  border-bottom: 1px solid var(--border);
  color: var(--ink-500);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: .04em;
  text-align: left;
  text-transform: uppercase;
`;

export const HtmlTd = styled.td`
  max-width: 150px;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
  &:not(:first-child) {
    padding-left: 2em;
  };
  &:last-child {
    text-align: right;
  };
`;

export const HtmlTr = styled.tr`
  &:last-child > td {
    border-bottom: 0;
  };
  &:hover > td {
    background-color: var(--row-hover);
  };
`;
