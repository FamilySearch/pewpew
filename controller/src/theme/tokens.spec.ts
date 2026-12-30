import {
  CHEVRON_PATH,
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  chartTheme,
  chevronUrl,
  controlsCss,
  cssVar,
  darkColors,
  dropdownPaddingRight,
  errorPalettes,
  getActiveTheme,
  getPreferredTheme,
  getStoredTheme,
  lightColors,
  onThemeChange,
  seriesPalettes,
  setTheme,
  themeCss,
  themeInitScript
} from "./tokens";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockMatchMedia = (dark: boolean) => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: dark }) as any;
};

describe("Quala tokens", () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    window.localStorage.clear();
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });

  it("defines every light token in dark too", () => {
    expect(Object.keys(darkColors).sort()).toEqual(Object.keys(lightColors).sort());
  });

  it("builds var() references", () => {
    expect(cssVar("paper")).toBe("var(--paper)");
  });

  it("writes light, dark and OS-preference blocks", () => {
    const css = themeCss();
    expect(css).toContain(":root, [data-theme=\"light\"]");
    expect(css).toContain(`--paper: ${lightColors.paper};`);
    expect(css).toContain("[data-theme=\"dark\"]");
    expect(css).toContain(`--paper: ${darkColors.paper};`);
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("--radius: 10px;");
  });

  describe("controlsCss", () => {
    const css = controlsCss();

    it("builds the chevron url with the color encoded", () => {
      const url = chevronUrl("#5D6369");
      expect(url.startsWith("url(\"data:image/svg+xml,")).toBe(true);
      expect(url).toContain("%235D6369");
      expect(decodeURIComponent(url)).toContain(`d='${CHEVRON_PATH}'`);
    });

    it("gives every dropdown the Quala Select geometry: 14px chevron, 10px in from the right, 8px gap", () => {
      expect(dropdownPaddingRight).toBe("32px");
      expect(css).toContain("appearance: none;");
      expect(css).toContain("padding-right: 32px;");
      expect(css).toContain("background-position: right 10px center;");
      expect(css).toContain("background-size: 14px 14px;");
    });

    it("draws the select chevron in each theme's ink-500", () => {
      expect(css).toContain(`:root select:not([multiple]) { background-image: ${chevronUrl(lightColors["ink-500"])}; }`);
      expect(css).toContain(`[data-theme="dark"] select:not([multiple]) { background-image: ${chevronUrl(darkColors["ink-500"])}; }`);
      expect(css).toContain(`@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) select:not([multiple]) { background-image: ${chevronUrl(darkColors["ink-500"])}; } }`);
    });

    it("replaces the solid <details> marker with the chevron after the summary text", () => {
      expect(css).toMatch(/summary \{[^}]*list-style: none;/);
      expect(css).toMatch(/summary::-webkit-details-marker \{\s*display: none;/);
      expect(css).toMatch(/summary::after \{[^}]*mask: url\("data:image\/svg\+xml,/);
      expect(css).toMatch(/details\[open\] > summary::after \{\s*transform: rotate\(180deg\);/);
    });

    it("restores the native select arrow and a visible summary chevron in forced-colors mode", () => {
      const forced = css.slice(css.indexOf("@media (forced-colors: active)"));
      expect(forced).not.toBe(css);
      expect(forced).toMatch(/select:not\(\[multiple\]\) \{[^}]*appearance: auto;[^}]*background-image: none;/);
      expect(forced).toMatch(/summary::after \{[^}]*background-color: CanvasText;/);
    });
  });

  describe("stored and preferred theme", () => {
    it("returns undefined with nothing or junk stored", () => {
      expect(getStoredTheme()).toBeUndefined();
      window.localStorage.setItem(THEME_STORAGE_KEY, "purple");
      expect(getStoredTheme()).toBeUndefined();
    });

    it("returns undefined when storage throws", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
      expect(getStoredTheme()).toBeUndefined();
    });

    it("prefers the stored choice over the OS", () => {
      mockMatchMedia(true);
      window.localStorage.setItem(THEME_STORAGE_KEY, "light");
      expect(getPreferredTheme()).toBe("light");
    });

    it("falls back to the OS preference, then light", () => {
      mockMatchMedia(true);
      expect(getPreferredTheme()).toBe("dark");
      mockMatchMedia(false);
      expect(getPreferredTheme()).toBe("light");
      window.matchMedia = (() => { throw new Error("no matchMedia"); }) as any;
      expect(getPreferredTheme()).toBe("light");
    });

    it("reads the active theme from the page, else the preference", () => {
      mockMatchMedia(false);
      expect(getActiveTheme()).toBe("light");
      document.documentElement.setAttribute("data-theme", "dark");
      expect(getActiveTheme()).toBe("dark");
    });
  });

  describe("setTheme / onThemeChange", () => {
    it("applies, stores and announces the theme", () => {
      const listener = vi.fn();
      const unsubscribe = onThemeChange(listener);
      setTheme("dark");
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
      expect(listener).toHaveBeenCalledWith("dark");
      unsubscribe();
      setTheme("light");
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("follows a theme change made in another tab", () => {
      const listener = vi.fn();
      const unsubscribe = onThemeChange(listener);
      window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "dark" }));
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(listener).toHaveBeenCalledWith("dark");
      window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "bogus" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "other", newValue: "light" }));
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
    });

    it("still applies the theme when storage throws", () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
      const listener = vi.fn();
      window.addEventListener(THEME_CHANGE_EVENT, listener);
      setTheme("dark");
      window.removeEventListener(THEME_CHANGE_EVENT, listener);
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe("themeInitScript", () => {
    const run = () => new Function(themeInitScript)();

    it("uses the stored theme", () => {
      window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
      run();
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    });

    it("falls back to the OS preference", () => {
      mockMatchMedia(true);
      run();
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      mockMatchMedia(false);
      run();
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    });
  });

  describe("chartTheme", () => {
    it("returns the light chart colors", () => {
      const theme = chartTheme("light");
      expect(theme.series).toBe(seriesPalettes.light);
      expect(theme.errors).toBe(errorPalettes.light);
      expect(theme.text).toBe(lightColors["ink-500"]);
      expect(theme.grid).toBe(lightColors.border);
      expect(theme.tooltipBg).toBe(lightColors["inverse-bg"]);
      expect(theme.axisFontSize).toBe(11);
    });

    it("follows the active theme by default", () => {
      document.documentElement.setAttribute("data-theme", "dark");
      expect(chartTheme().series).toBe(seriesPalettes.dark);
      expect(chartTheme().text).toBe(darkColors["ink-500"]);
    });

    it("has palettes of valid hex colors", () => {
      for (const palette of [...Object.values(seriesPalettes), ...Object.values(errorPalettes)]) {
        for (const color of palette) {
          expect(color).toMatch(/^#[0-9A-F]{6}$/);
        }
      }
    });
  });
});
