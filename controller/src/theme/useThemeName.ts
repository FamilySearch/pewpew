import { ThemeName, getActiveTheme, onThemeChange } from "./tokens";
import { useEffect, useState } from "react";

/**
 * The active theme, re-rendering the caller on every switch. Starts as "light" so the server render
 * and hydration match, then reads the real theme after mount. Components that render chart colors
 * (custom legends) use it so their swatches follow restyleCharts.
 */
export function useThemeName (): ThemeName {
  const [theme, setThemeName] = useState<ThemeName>("light");
  useEffect(() => {
    setThemeName(getActiveTheme());
    return onThemeChange(setThemeName);
  }, []);
  return theme;
}

export default useThemeName;
