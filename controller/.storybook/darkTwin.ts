/**
 * Builds a "Dark" twin of a story, pinned to the Quala dark theme regardless of the toolbar. Accepts
 * a function story or an object story, so both can be compared against Light without the toolbar.
 */
export function darkTwin<T extends object> (story: T) {
  const base = typeof story === "function" ? { render: story } : story;
  return {
    ...base,
    name: "Dark",
    globals: { ...(base as { globals?: Record<string, unknown> }).globals, theme: "dark" }
  };
}

export default darkTwin;
