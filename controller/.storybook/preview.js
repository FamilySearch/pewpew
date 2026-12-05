// https://www.npmjs.com/package/storybook-addon-next-router
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime"; // next 13.5
import { setTheme } from "../src/theme/tokens";

/**
 * Quala light/dark switch for every story. Stories render GlobalStyle (which carries the theme's CSS
 * variables), so setting data-theme on <html> is all a story needs. A story can pin a theme with
 * `globals: { theme: "dark" }`.
 */
const withQualaTheme = (Story, context) => {
  setTheme(context.globals.theme === "dark" ? "dark" : "light");
  return Story();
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
