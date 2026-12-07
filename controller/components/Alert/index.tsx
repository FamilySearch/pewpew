import { Div } from "../Div";
import styled from "styled-components";

// Quala alerts (mockup .alert): tinted background, matching border and text, all from theme tokens
export const Alert = styled(Div)`
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin-bottom: .5rem;
  margin-top: .5rem;
  font-size: 13px;
  background-color: var(--paper-2);
  color: var(--ink-700);
`;

export const Success = styled(Alert)`
  color: var(--euc-700);
  background-color: var(--euc-50);
  border-color: var(--euc-300);
`;

export const Danger = styled(Alert)`
  color: var(--bad);
  background-color: var(--bad-bg);
  border-color: var(--bad);
`;

export const Warning = styled(Alert)`
  color: var(--warn-fg);
  background-color: var(--warn-bg);
  border-color: var(--warn-border);
`;

export const Info = styled(Alert)`
  color: var(--ink-700);
  background-color: var(--paper-2);
  border-color: var(--border);
`;

/** Bold heading line inside an alert */
export const AlertTitle = styled.div`
  font-weight: 600;
  margin-bottom: 4px;
`;

/** Bulleted messages inside an alert, in a readable monospace with wrapping */
export const AlertList = styled.ul`
  margin: 6px 0 0;
  padding-left: 18px;
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.5;
  text-align: left;
  overflow-wrap: anywhere;
  li + li {
    margin-top: 4px;
  }
`;

export default Alert;
