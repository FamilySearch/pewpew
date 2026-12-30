import { belowSm, minTouchTarget } from "../../src/theme/tokens";
import styled, { css } from "styled-components";
import Link from "next/link";
import React from "react";
import type { Route } from "next";
import { formatPageHref } from "../../src/clientutil";

/* Quala button (mockup .btn): outlined surface; data-emphasis="high" is primary, "low" is ghost */
const quala = css`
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
  &[data-emphasis="danger"] {
    background-color: var(--bad);
    border-color: var(--bad);
    color: var(--on-accent);
  }
  &[data-emphasis="danger"]:hover:not(:disabled) {
    background-color: var(--bad);
    border-color: var(--bad);
    filter: brightness(1.08);
  }
  @media ${belowSm} {
    min-height: ${minTouchTarget}px;
    min-width: ${minTouchTarget}px;
  }
`;

/**
 * Every button is one size: 13px text, 34px minimum height. The theme only sets the margin now; the
 * old per-button font size, width and height are ignored so buttons stay uniform across pages.
 */
export const Button = styled.button<{ theme?: LinkButtonTheme }>`
  font-size: 13px;
  width: fit-content;
  text-align: center;
  margin: ${(props) => props.theme?.buttonMargin ?? "0 auto"};
  ${quala}
`;

/** A standard-size Quala button. data-emphasis: "high" is the primary action, "danger" a destructive one, "low" a ghost. */
export const ActionButton = styled.button`
  font-size: 13px;
  ${quala}
`;

/** Square icon-only button (delete, etc.). Pass an aria-label. data-tone="danger" turns it red on hover. */
export const IconButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-500);
  cursor: pointer;
  transition: background-color .15s, color .15s, border-color .15s;
  &:hover:not(:disabled) {
    background-color: var(--hover-surface);
    color: var(--ink-900);
  }
  &[data-tone="danger"]:hover:not(:disabled) {
    background-color: var(--bad-bg);
    border-color: var(--bad);
    color: var(--bad);
  }
  &:disabled {
    opacity: .45;
    cursor: not-allowed;
  }
  /* Clicks land on the button, not the svg, so handlers can read event.currentTarget */
  svg {
    pointer-events: none;
  }
  @media ${belowSm} {
    width: ${minTouchTarget}px;
    height: ${minTouchTarget}px;
  }
`;

export interface LinkButtonTheme {
  /** @deprecated ignored: every button is the same size */
  buttonFontSize?: string;
  /** @deprecated ignored: every button is the same size */
  buttonWidth?: string;
  /** @deprecated ignored: every button is the same size */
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
