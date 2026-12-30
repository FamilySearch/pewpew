import type { Configuration } from "webpack";
import type { StorybookConfig } from "@storybook/nextjs";

const config: StorybookConfig = {
  stories: ["../components/**/story.tsx"],
  addons: ["storybook/actions", "@storybook/addon-links"],
  features: {
    // legacyMdx1: true,
    // storyStoreV7: false, // Opt out of on-demand story loading
    // postcss: false,
  },
  staticDirs: ["../public"],
  // common/src/util/util.ts calls os.platform() at import time unless PEWPEW_BINARY_EXECUTABLE is set.
  // The "os": false fallback below makes os an empty module, so define the env var to skip that call.
  env: (envConfig) => ({ ...envConfig, PEWPEW_BINARY_EXECUTABLE: "pewpew" }),
  // In the future consider https://clacified.com/tech-science/16/how-to-set-up-storybook-v6-with-react-17
  typescript: {
    check: false,
    checkOptions: {},
    reactDocgen: "react-docgen-typescript",
    reactDocgenTypescriptOptions: {
      shouldExtractLiteralValuesFromEnum: true,
      propFilter: prop => prop.parent ? !/node_modules/.test(prop.parent.fileName) : true
    }
  },
  webpackFinal: (webpackConfig: Configuration) => {
    if (!webpackConfig.resolve) { webpackConfig.resolve = {}; }
    webpackConfig.resolve.fallback = {
      ...(webpackConfig.resolve.fallback || {}),
      "fs": false,
      "util": false,
      "path": false,
      "assert": false,
      "crypto": false,
      "os": false
    };
    if (!webpackConfig.experiments) { webpackConfig.experiments = {}; }
    webpackConfig.experiments.asyncWebAssembly = true;
    if (!webpackConfig.output) { webpackConfig.output = {}; }
    // config.output.publicPath = "/";
    webpackConfig.output.webassemblyModuleFilename = "static/wasm/[modulehash].wasm";
    if (!webpackConfig.output.environment) { webpackConfig.output.environment = {}; }
    webpackConfig.output.environment.asyncFunction = true;
    return webpackConfig;
  },
  framework: {
    name: "@storybook/nextjs",
    options: {}
  },
  docs: {
    autodocs: false
  }
};

export default config;