import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { setTheme } from "./tokens";
import useThemeName from "./useThemeName";

describe("useThemeName", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
    window.localStorage.clear();
  });

  it("reads the active theme after mount", () => {
    document.documentElement.setAttribute("data-theme", "dark");
    const { result } = renderHook(() => useThemeName());
    expect(result.current).toBe("dark");
  });

  it("re-renders on every theme switch", () => {
    document.documentElement.setAttribute("data-theme", "light");
    const { result } = renderHook(() => useThemeName());
    expect(result.current).toBe("light");
    act(() => setTheme("dark"));
    expect(result.current).toBe("dark");
    act(() => setTheme("light"));
    expect(result.current).toBe("light");
  });

  it("stops listening after unmount", () => {
    const { result, unmount } = renderHook(() => useThemeName());
    unmount();
    act(() => setTheme("dark"));
    expect(result.current).toBe("light");
  });
});
