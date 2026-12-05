import Link from "next/link";
import React from "react";
import type { Route } from "next";
import { formatPageHref } from "../../src/clientutil";
import styled from "styled-components";

export const Button = styled.button<{ theme: LinkButtonTheme }>`
  // Styled Components "patch" version broke typing:
  // https://github.com/styled-components/styled-components/issues/5572
  // But we may have to replace it because of https://github.com/styled-components/styled-components/issues/5573
  font-size: ${(props) => props.theme.buttonFontSize};
  width: ${(props) => props.theme.buttonWidth};
  height: ${(props) => props.theme.buttonHeight};
  text-align: center;
  margin: ${(props) => props.theme.buttonMargin};
  /* Quala button (mockup .btn): outlined surface; data-emphasis="high" is primary, "low" is ghost */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 34px;
  padding: 6px 14px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background-color: var(--surface);
  color: var(--ink-800);
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  transition: background-color .15s, border-color .15s;
  &:hover:not(:disabled) {
    border-color: var(--ink-400);
    background-color: var(--hover-surface);
  }
  &:disabled {
    opacity: .45;
    cursor: not-allowed;
  }
  &[data-emphasis="high"] {
    background-color: var(--inverse-bg);
    border-color: var(--inverse-bg);
    color: var(--inverse-fg);
  }
  &[data-emphasis="high"]:hover:not(:disabled) {
    background-color: var(--inverse-hover);
    border-color: var(--inverse-hover);
  }
  &[data-emphasis="low"] {
    background-color: transparent;
    border-color: transparent;
  }
`;

export interface LinkButtonTheme {
  buttonFontSize?: string;
  buttonWidth?: string;
  buttonHeight?: string;
  buttonMargin?: string;
}

export const defaultButtonTheme: LinkButtonTheme = { buttonFontSize: "13px", buttonWidth: "fit-content", buttonHeight: "fit-content", buttonMargin: "0 auto" };

// What this returns or calls from the parents
export interface LinkButtonProps {
  name?: string;
  href: Route;
  target?: string;
  title?: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  theme?: LinkButtonTheme;
  "data-testid"?: string;
  children: any;
}

export const LinkButton = ({
  name,
  href,
  target,
  title,
  onClick,
  theme,
  "data-testid": dataTestId,
  children
}: LinkButtonProps) => {
  return (
    <React.Fragment>
      {/* https://nextjs.org/docs/messages/invalid-new-link-with-extra-anchor */}
      <Link href={href} as={formatPageHref(href)} title={title} legacyBehavior>
        <a href={formatPageHref(href)} title={title} target={target} data-testid={dataTestId}>
          <Button name={name} theme={{...defaultButtonTheme, ...theme}} onClick={onClick}>{children}</Button>
        </a>
      </Link>
    </React.Fragment>
  );
};

export default LinkButton;
