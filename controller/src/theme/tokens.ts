// Quala design tokens for the PewPew controller. This is the ONE source of truth for theme values:
// the color sets are ported from perfqadashboards src/theme/tokens.ts (the approved Quala mockup's
// :root / [data-theme="dark"] blocks). Components use them as CSS variables (`var(--paper)`, see
// cssVar); canvas charts, which cannot read CSS variables, use chartTheme().

export type ThemeName = "light" | "dark";

export const lightColors = {
  // Surfaces
  "paper": "#FAF7F0",
  "paper-2": "#F3EEE3",
  "surface": "#FFFFFF",
  "border": "#E4DDCF",
  "border-strong": "#D3CBBB",
  // Ink
  "ink-900": "#1C1F22",
  "ink-800": "#272B2F",
  "ink-700": "#383D42",
  "ink-500": "#5D6369",
  "ink-400": "#80868C",
  "ink-300": "#A9AEB2",
  // Eucalyptus accent
  "euc-700": "#3F6650",
  "euc-600": "#4E7B60",
  "euc-500": "#6A9A7B",
  "euc-300": "#A9C9B2",
  "euc-100": "#E5EFE7",
  "euc-50": "#F2F7F2",
  "euc-glow": "#9FE0B4",
  // Status
  "good": "#4E7B60",
  "warn": "#B07A1E",
  "bad": "#A33B31",
  "warn-bg": "#FBF3E3",
  "bad-bg": "#F9ECE9",
  "warn-border": "#EBD9B4",
  "warn-fg": "#6E4E14",
  // Categories (badges, scheduled status, calendar queues)
  "cat-perf": "#3E5C76",
  "cat-a11y": "#6B5884",
  "cat-seo": "#8A6A2C",
  "badge-perf": "#E8EDF2",
  // Inverse (primary buttons, selected segments, tooltips)
  "inverse-bg": "#1C1F22",
  "inverse-fg": "#FFFFFF",
  "inverse-hover": "#383D42",
  "on-accent": "#FFFFFF",
  // Header
  "hdr-bg": "#1C1F22",
  "hdr-fg": "#E9E6DF",
  "hdr-muted": "#C9C6BF",
  "hdr-strong": "#FFFFFF",
  "hdr-border": "#000000",
  "hdr-line": "#3A3F44",
  "hdr-ctl": "#272B2F",
  "hdr-ctl-hover": "#5D6369",
  "hdr-chev": "#A9AEB2",
  // Misc
  "hover-surface": "#FDFCF9",
  "row-hover": "#FCFBF7",
  "scrim": "rgba(28, 31, 34, .35)",
  "mono-bg": "#FFFFFF",
  "focus-ring": "#4E7B60",
  "control-border": "#80868C",
  "text-muted": "#5D6369",
  // Shadows
  "shadow-1": "0 1px 2px rgba(28, 31, 34, .06), 0 1px 1px rgba(28, 31, 34, .04)",
  "shadow-2": "0 8px 28px rgba(28, 31, 34, .12)",
  "shadow-hover": "0 4px 16px rgba(28, 31, 34, .08)"
} as const;

export type ColorToken = keyof typeof lightColors;
export type ColorSet = Record<ColorToken, string>;

export const darkColors: ColorSet = {
  "paper": "#121416",
  "paper-2": "#22262A",
  "surface": "#181B1E",
  "border": "#2A2F33",
  "border-strong": "#3A4045",
  "ink-900": "#F1EDE4",
  "ink-800": "#DEDAD2",
  "ink-700": "#C3C0B9",
  "ink-500": "#9CA2A7",
  "ink-400": "#7E858B",
  "ink-300": "#596167",
  "euc-700": "#A3D1B1",
  "euc-600": "#82B894",
  "euc-500": "#5E9A73",
  "euc-300": "#3B5E49",
  "euc-100": "#1F3127",
  "euc-50": "#18241D",
  "euc-glow": "#9FE0B4",
  "good": "#82B894",
  "warn": "#EAB659",
  "bad": "#D37364",
  "warn-bg": "#2A2215",
  "bad-bg": "#2D1B19",
  "warn-border": "#4A3A1C",
  "warn-fg": "#E9C987",
  "cat-perf": "#93B6D4",
  "cat-a11y": "#BBA9DA",
  "cat-seo": "#D9B873",
  "badge-perf": "#1E2A35",
  "inverse-bg": "#F1EDE4",
  "inverse-fg": "#15171A",
  "inverse-hover": "#DCD7CC",
  "on-accent": "#0E1A13",
  "hdr-bg": "#0C0E10",
  "hdr-fg": "#E3DFD6",
  "hdr-muted": "#A9AEB2",
  "hdr-strong": "#FFFFFF",
  "hdr-border": "#22262A",
  "hdr-line": "#2C3136",
  "hdr-ctl": "#181B1E",
  "hdr-ctl-hover": "#4A5157",
  "hdr-chev": "#9CA2A7",
  "hover-surface": "#1E2225",
  "row-hover": "#1C2023",
  "scrim": "rgba(0, 0, 0, .6)",
  "mono-bg": "#181B1E",
  "focus-ring": "#82B894",
  "control-border": "#7E858B",
  "text-muted": "#9CA2A7",
  "shadow-1": "0 1px 2px rgba(0, 0, 0, .4)",
  "shadow-2": "0 12px 36px rgba(0, 0, 0, .55)",
  "shadow-hover": "0 6px 20px rgba(0, 0, 0, .45)"
};

export const themeColors: Record<ThemeName, ColorSet> = { light: lightColors, dark: darkColors };

// Categorical chart series (the mockup's CAT_LIGHT / CAT_DARK): muted, never rainbow; the dark set is
// lighter so lines hold up on charcoal. Each reaches 3:1 on `surface`.
export const seriesPalettes: Record<ThemeName, readonly string[]> = {
  light: ["#4E7B60", "#3E5C76", "#C08A2E", "#A65A45", "#6B5884", "#3F8A8C", "#7D9680", "#A4906C", "#50565C", "#B07A86"],
  dark: ["#82B894", "#7FA6C9", "#D8A649", "#D98A73", "#AE98D2", "#5FB3B5", "#B5CDB9", "#CDB98F", "#A3A9AE", "#D3A0AB"]
};

// Error / non-2xx series: the warm end of the Quala palette (bad, warn, terracotta, rose, ochre), so
// error charts read as errors without turning into a rainbow.
export const errorPalettes: Record<ThemeName, readonly string[]> = {
  light: ["#A33B31", "#B07A1E", "#A65A45", "#8A4F66", "#8A6A2C", "#C0705F", "#6E4E14", "#9A3F34"],
  dark: ["#D37364", "#EAB659", "#D98A73", "#D9A0B5", "#D9B873", "#A85C4F", "#E9C987", "#E58373"]
};

/** `var(--token)` for use inside styled-components CSS and inline styles. */
export const cssVar = (token: ColorToken): string => `var(--${token})`;

export const radii = { card: "10px", control: "6px", modal: "14px", pill: "999px" } as const;

export const fonts = {
  sans: "\"Inter\", -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, Helvetica, Arial, sans-serif",
  mono: "\"SF Mono\", ui-monospace, Menlo, Consolas, monospace"
} as const;

export const typeScale = {
  body: { size: "14px", lineHeight: 1.5, weight: 400 },
  small: { size: "12px", lineHeight: 1.4, weight: 400 },
  pageTitle: { size: "24px", lineHeight: 1.25, weight: 650 },
  sectionTitle: { size: "17px", lineHeight: 1.3, weight: 600 },
  cardTitle: { size: "15px", lineHeight: 1.35, weight: 600 },
  tableHeader: { size: "12px", lineHeight: 1.3, weight: 600 },
  axis: { size: 11 }
} as const;

export const layout = { headerHeight: "56px", controlHeight: "34px", contentMaxWidth: "1360px", gutter: "24px" } as const;

const colorDeclarations = (colors: ColorSet): string =>
  Object.entries(colors).map(([token, value]) => `--${token}: ${value};`).join(" ");

/**
 * The global CSS for both themes. Light is the default (`:root`), `[data-theme="dark"]` switches,
 * and with no stored choice the OS preference wins (the prefers-color-scheme block, for when the
 * pre-paint script did not run).
 */
export const themeCss = (): string => `
:root, [data-theme="light"] { color-scheme: light; ${colorDeclarations(lightColors)} }
[data-theme="dark"] { color-scheme: dark; ${colorDeclarations(darkColors)} }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; ${colorDeclarations(darkColors)} } }
:root { --radius: ${radii.card}; --radius-sm: ${radii.control}; --font: ${fonts.sans}; --mono: ${fonts.mono}; --hdr-h: ${layout.headerHeight}; }
`;

/** The one chevron the app uses for dropdowns and expand/collapse toggles (24x24 viewBox, stroked). */
export const CHEVRON_PATH = "M6 9l6 6 6-6";

/**
 * Quala Select geometry: a 14px chevron sitting 10px in from the control's right edge, with an 8px
 * gap to the value, so a dropdown's right padding is 32px.
 */
export const dropdownGeometry = { chevronSize: 14, chevronInset: 10, chevronGap: 8 } as const;
export const dropdownPaddingRight = `${dropdownGeometry.chevronInset + dropdownGeometry.chevronSize + dropdownGeometry.chevronGap}px`;

/** The chevron as a CSS url(), for the places an <svg> element can't go (a native <select>, ::after). */
export const chevronUrl = (color: string): string => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' "
    + `stroke='${color}' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='${CHEVRON_PATH}'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

const selectChevron = (theme: ThemeName): string =>
  `select:not([multiple]) { background-image: ${chevronUrl(themeColors[theme]["ink-500"])}; }`;

/**
 * Global control styles. Native selects lose the browser arrow and draw the Quala chevron with the
 * Select geometry (a background image can't read CSS variables, so each theme gets its own color).
 * <details> drops the solid triangle marker and shows the chevron after the summary text instead.
 */
export const controlsCss = (): string => `
select:not([multiple]) {
  appearance: none;
  -webkit-appearance: none;
  padding-right: ${dropdownPaddingRight};
  background-repeat: no-repeat;
  background-position: right ${dropdownGeometry.chevronInset}px center;
  background-size: ${dropdownGeometry.chevronSize}px ${dropdownGeometry.chevronSize}px;
  cursor: pointer;
}
:root ${selectChevron("light")}
[data-theme="dark"] ${selectChevron("dark")}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) ${selectChevron("dark")} }
summary {
  cursor: pointer;
  list-style: none;
}
summary::-webkit-details-marker {
  display: none;
}
summary::after {
  content: "";
  display: inline-block;
  width: ${dropdownGeometry.chevronSize}px;
  height: ${dropdownGeometry.chevronSize}px;
  margin-left: 6px;
  vertical-align: -2px;
  background-color: currentColor;
  -webkit-mask: ${chevronUrl("#000")} center / contain no-repeat;
  mask: ${chevronUrl("#000")} center / contain no-repeat;
  transition: transform .15s;
}
details[open] > summary::after {
  transform: rotate(180deg);
}
@media (forced-colors: active) {
  :root select:not([multiple]), :root:not([data-theme="light"]) select:not([multiple]) {
    appearance: auto;
    -webkit-appearance: auto;
    background-image: none;
  }
  summary::after {
    forced-color-adjust: none;
    background-color: CanvasText;
  }
}
`;

export const THEME_STORAGE_KEY = "quala-theme";
export const THEME_CHANGE_EVENT = "quala-theme-change";

/**
 * Inline script for <head>: sets data-theme before first paint so a dark-mode user never sees a
 * light flash. Same logic as getPreferredTheme, written out because it runs before any bundle.
 */
export const themeInitScript = `(function(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");
if(t!=="light"&&t!=="dark"){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}
document.documentElement.setAttribute("data-theme",t);}catch(e){}})();`;

const isThemeName = (value: unknown): value is ThemeName => value === "light" || value === "dark";

/** The theme the user picked last, or undefined when they never picked (or storage is blocked). */
export function getStoredTheme (): ThemeName | undefined {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeName(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

/** Stored choice, else the OS preference, else light. */
export function getPreferredTheme (): ThemeName {
  const stored = getStoredTheme();
  if (stored) {
    return stored;
  }
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** The theme on the page now. Light during SSR or before the init script ran. */
export function getActiveTheme (): ThemeName {
  if (typeof document === "undefined") {
    return "light";
  }
  const attr = document.documentElement.getAttribute("data-theme");
  return isThemeName(attr) ? attr : getPreferredTheme();
}

/** Applies a theme to the page, remembers it, and tells listeners (charts re-color themselves). */
export function setTheme (theme: ThemeName): void {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage blocked (private window): the theme still applies for this page view.
  }
  window.dispatchEvent(new CustomEvent<ThemeName>(THEME_CHANGE_EVENT, { detail: theme }));
}

/** Subscribes to theme changes made with setTheme, here or in another tab. Returns the unsubscribe function. */
export function onThemeChange (listener: (theme: ThemeName) => void): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  const handler = (event: Event) => listener((event as CustomEvent<ThemeName>).detail);
  // A toggle in another tab only writes localStorage, so follow it here too.
  const storageHandler = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY && isThemeName(event.newValue)) {
      document.documentElement.setAttribute("data-theme", event.newValue);
      listener(event.newValue);
    }
  };
  window.addEventListener(THEME_CHANGE_EVENT, handler);
  window.addEventListener("storage", storageHandler);
  return () => {
    window.removeEventListener(THEME_CHANGE_EVENT, handler);
    window.removeEventListener("storage", storageHandler);
  };
}

export interface ChartTheme {
  series: readonly string[];
  errors: readonly string[];
  /** Axis tick labels and titles */
  text: string;
  /** Horizontal gridlines */
  grid: string;
  tooltipBg: string;
  tooltipFg: string;
  fontFamily: string;
  axisFontSize: number;
}

/**
 * Concrete chart colors for a theme (canvas can't resolve CSS variables). Axis rules from the
 * mockup: ink-500 tick labels at 11px, border-colored horizontal gridlines only, no axis lines,
 * inverse-colored tooltips.
 */
export function chartTheme (theme: ThemeName = getActiveTheme()): ChartTheme {
  const colors = themeColors[theme];
  return {
    series: seriesPalettes[theme],
    errors: errorPalettes[theme],
    text: colors["ink-500"],
    grid: colors.border,
    tooltipBg: colors["inverse-bg"],
    tooltipFg: colors["inverse-fg"],
    fontFamily: fonts.sans,
    axisFontSize: typeScale.axis.size
  };
}
