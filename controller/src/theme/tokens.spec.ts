import {
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  belowSm,
  breakpoints,
  chartTheme,
  cssVar,
  darkColors,
  errorPalettes,
  getActiveTheme,
  getPreferredTheme,
  getStoredTheme,
  lightColors,
  minTouchTarget,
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

  it("matches phones (below the sm breakpoint) with belowSm", () => {
    expect(breakpoints.sm).toBe(640);
    expect(belowSm).toBe("(max-width: 639px)");
    expect(minTouchTarget).toBeGreaterThanOrEqual(40);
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
