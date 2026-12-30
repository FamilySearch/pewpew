import { belowSm } from "../../src/theme/tokens";
import styled from "styled-components";

export const EndpointDiv = styled.div`
  margin-bottom: 1em;
  padding: 0;
`;

export const HashAnchorLink = styled.a`
  margin-left: 0.4em;
  color: var(--ink-400);
  text-decoration: none;
  font-size: 0.75em;
  vertical-align: middle;
  opacity: 0;
  transition: opacity 0.15s;

  &:hover {
    color: var(--euc-600);
  }
`;

export const H3 = styled.h3`
  text-align: left;
  word-break: break-all;

  &:hover ${HashAnchorLink} {
    opacity: 1;
  }
`;

export const EndpointDiv1 = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;

  /* Centered, the column would size to its widest table; cap it so HtmlTableScroll scrolls instead */
  @media ${belowSm} {
    max-width: 100%;
    min-width: 0;
  }
`;

export const RttDiv = styled(EndpointDiv1)`
  margin-bottom: 2em;
`;

export const FlexRow = styled.div`
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;

  @media ${belowSm} {
    max-width: 100%;
    min-width: 0;

    & > * {
      max-width: 100%;
      min-width: 0;
    }
  }
`;

export const EndpointDiv2 = styled(FlexRow)`
  align-items: center;
`;

export const RttTable = styled(EndpointDiv1)`
  max-width: 400px;
  margin-right: 15px;

  @media ${belowSm} {
    max-width: 100%;
    margin-right: 0;
  }
`;

export const StyledUl = styled.ul`
  list-style: none;
`;

/**
 * Sized box that Chart.js fills. Chart.js reads its size from the canvas's parent, so the parent
 * must be a dedicated block with a fixed height. Forcing the canvas size with CSS instead makes the
 * backing store and the CSS size disagree and squashes everything drawn, tooltips included.
 *
 * Chart.js writes a pixel width onto the canvas, and a grid or flex item's default minimum is its
 * content, so without inline-size containment a narrowed window could never shrink the chart's column.
 */
export const ChartBox = styled.div`
  position: relative;
  width: 100%;
  height: 270px;
  min-width: 0;
  contain: inline-size;
`;
