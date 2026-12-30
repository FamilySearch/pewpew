import { CHEVRON_PATH, dropdownGeometry } from "../../src/theme/tokens";
import React from "react";

type IconProps = React.SVGProps<SVGSVGElement>;

const strokeProps = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
  xmlns: "http://www.w3.org/2000/svg"
} as const;

/**
 * The app's one chevron (the header Environment selector's). Every dropdown and expand/collapse toggle
 * uses it, placed after its label. Points down; rotate it 180deg for the open state.
 */
export const ChevronIcon = (props: IconProps) => (
  <svg width={dropdownGeometry.chevronSize} height={dropdownGeometry.chevronSize} data-icon="chevron" {...strokeProps} {...props}>
    <path d={CHEVRON_PATH} />
  </svg>
);

/** The chevron for an expand/collapse toggle or a menu button: down when closed, up when open. */
export const DisclosureChevron = ({ expanded, style, ...props }: IconProps & { expanded: boolean }) => (
  <ChevronIcon
    data-expanded={expanded}
    style={{ flex: "none", transition: "transform .15s", transform: expanded ? "rotate(180deg)" : undefined, ...style }}
    {...props}
  />
);

/** Eye, for "view" actions. */
export const EyeIcon = (props: IconProps) => (
  <svg width="16" height="16" data-icon="eye" {...strokeProps} {...props}>
    <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

/** Trash can. Same glyph as the Perf QA dashboards DeleteIcon, so both apps match. */
export const DeleteIcon = (props: IconProps) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" {...props}>
    <path
      d="M7 4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2h4a1 1 0 1 1 0 2h-1.069l-.867 12.142A2 2 0 0 1 17.069 22H6.93a2 2 0 0 1-1.995-1.858L4.07 8H3a1 1 0 0 1 0-2h4V4zm2 2h6V4H9v2zM6.074 8l.857 12H17.07l.857-12H6.074zM10 10a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1zm4 0a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1z"
      fill="currentColor"
    />
  </svg>
);

/** Plus sign. Same glyph as the Perf QA dashboards PlusIcon. */
export const PlusIcon = (props: IconProps) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" {...props}>
    <path
      d="M12 5a1 1 0 0 1 1 1v5h5a1 1 0 1 1 0 2h-5v5a1 1 0 1 1-2 0v-5H6a1 1 0 1 1 0-2h5V6a1 1 0 0 1 1-1z"
      fill="currentColor"
    />
  </svg>
);
