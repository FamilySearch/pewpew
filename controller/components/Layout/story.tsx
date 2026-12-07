import { Layout, OTHER_CONTROLLERS_DEFAULT, OtherControllers } from ".";
import { AuthPermission } from "../../types";

/**
 * Developing and visually testing components in isolation before composing them in your app is useful.
 * This file shows an example of that for the Layout component.
 * Source: https://storybook.js.org
 */

// Example controllers so the Environment selector has something to show
const EXAMPLE_CONTROLLERS: OtherControllers = {
  ...OTHER_CONTROLLERS_DEFAULT,
  Integration: { url: "https://integration.example.com/", hover: "Integration environment" },
  Beta: { url: "https://beta.example.com/", hover: "Beta environment" },
  Production: { url: "https://prod.example.com/", hover: "Production environment" }
};
const NO_DEV: OtherControllers = { ...EXAMPLE_CONTROLLERS };
delete NO_DEV["Integration"];
const NO_TEST: OtherControllers = { ...EXAMPLE_CONTROLLERS };
delete NO_TEST["Beta"];
const NO_PROD: OtherControllers = { ...EXAMPLE_CONTROLLERS };
delete NO_PROD["Production"];

export default {
  title: "Layout"
};

export const Default = () => <Layout authPermission={undefined}>Some children</Layout>;

export const _Admin = () => <Layout authPermission={AuthPermission.Admin}>Some children</Layout>;

export const _User = () => <Layout authPermission={AuthPermission.User}>Some children</Layout>;

/** Quala light theme, pinned regardless of the toolbar */
export const LightTheme = {
  render: () => <Layout authPermission={AuthPermission.Admin}>Some children</Layout>,
  globals: { theme: "light" }
};

/** Quala dark theme, pinned regardless of the toolbar */
export const DarkTheme = {
  render: () => <Layout authPermission={AuthPermission.Admin}>Some children</Layout>,
  globals: { theme: "dark" }
};

export const _ReadOnly = {
  render: () => <Layout authPermission={AuthPermission.ReadOnly}>Some children</Layout>,

  name: "ReadOnly"
};

export const DevController = () => (
  <Layout authPermission={undefined} otherControllers={NO_DEV}>
    Some children
  </Layout>
);

export const TestController = () => (
  <Layout authPermission={undefined} otherControllers={NO_TEST}>
    Some children
  </Layout>
);

export const ProdController = () => (
  <Layout authPermission={undefined} otherControllers={NO_PROD}>
    Some children
  </Layout>
);
