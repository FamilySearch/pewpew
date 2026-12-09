/* global document, window, CustomEvent */
// https://www.npmjs.com/package/storybook-addon-next-router
import { GlobalStyle } from "../components/Layout";
import React from "react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime"; // next 13.5

/**
 * Quala light/dark switch for every story. The decorator mounts GlobalStyle (which carries the theme's
 * CSS variables) next to every story, so components that don't render it themselves (Layout) still get
 * the tokens. A story that also renders GlobalStyle is unaffected. A story can pin a theme with
 * `globals: { theme: "dark" }`.
 */
const ThemeSync = ({ theme, children }) => {
  // After commit, not during render: the change event setStates in mounted theme consumers (Layout
  // toggle, chart legends). Sets the attribute directly so the toolbar choice isn't saved to localStorage.
  React.useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    window.dispatchEvent(new CustomEvent("quala-theme-change", { detail: theme }));
  }, [theme]);
  return React.createElement(React.Fragment, null, children);
};

const withQualaTheme = (Story, context) => {
  const theme = context.globals.theme === "dark" ? "dark" : "light";
  return React.createElement(ThemeSync, { theme }, React.createElement(GlobalStyle), React.createElement(Story));
};

// https://github.com/storybookjs/storybook/blob/next/MIGRATION.md#default-export-in-previewjs
/** @type { import('@storybook/react').Preview } */
const preview = {
  nextRouter: {
    Provider: RouterContext.Provider
  },
  globalTypes: {
    theme: {
      description: "Quala theme",
      toolbar: {
        title: "Theme",
        icon: "mirror",
        items: [
          { value: "light", title: "Light", icon: "sun" },
          { value: "dark", title: "Dark", icon: "moon" }
        ],
        dynamicTitle: true
      }
    }
  },
  initialGlobals: {
    theme: "light"
  },
  decorators: [withQualaTheme]
  // Can't get this to work
  // https://storybook.js.org/blog/integrate-nextjs-and-storybook-automatically/
  // nextjs: {
  //   router: {
  //     basePath: '/profile',
  //   },
  // }
};
export default preview;
