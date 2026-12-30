vi.mock("../../src/authclient", () => ({
  logout: vi.fn()
}));
const runtimeConfig = vi.hoisted(() => ({ HIDE_ENVIRONMENT: "", OTHER_CONTROLLERS: "" }));
vi.mock("../../src/runtimeConfig", () => ({
  useRuntimeConfig: () => runtimeConfig
}));
vi.mock("next/head", () => ({ default: ({ children }: any) => <>{children}</> }));
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

import Layout, { parseOtherControllers } from ".";
import { belowSm, breakpoints, minTouchTarget } from "../../src/theme/tokens";
import { fireEvent, render, screen } from "@testing-library/react";
import { AuthPermission } from "../../types";
import { phoneRule } from "../phoneCss.testutil";
import { readFileSync } from "fs";
import { resolve } from "path";

describe("Layout Component", () => {
  it("renders children", () => {
    render(
      <Layout authPermission={AuthPermission.User}>
        <div data-testid="child-content">Hello World</div>
      </Layout>
    );
    expect(screen.getByTestId("child-content")).toBeInTheDocument();
    expect(screen.getByText("Hello World")).toBeInTheDocument();
  });

  it("renders nav links for New Test, Test History, Calendar, Yaml Creator", () => {
    render(
      <Layout authPermission={AuthPermission.User}>
        <span>content</span>
      </Layout>
    );
    expect(screen.getByTestId("nav-new-test")).toBeInTheDocument();
    expect(screen.getByTestId("nav-test-history")).toBeInTheDocument();
    expect(screen.getByTestId("nav-calendar")).toBeInTheDocument();
    expect(screen.getByTestId("nav-logout")).toBeInTheDocument();
    expect(screen.getByText("Yaml Creator")).toBeInTheDocument();
  });

  it("hides admin link when authPermission is not Admin", () => {
    render(
      <Layout authPermission={AuthPermission.User}>
        <span>content</span>
      </Layout>
    );
    expect(screen.queryByTestId("nav-admin")).not.toBeInTheDocument();
  });

  it("shows admin link when authPermission is Admin", () => {
    render(
      <Layout authPermission={AuthPermission.Admin}>
        <span>content</span>
      </Layout>
    );
    expect(screen.getByTestId("nav-admin")).toBeInTheDocument();
  });

  it("renders a custom title via Head", () => {
    render(
      <Layout authPermission={undefined} title="My Custom Title">
        <span>content</span>
      </Layout>
    );
    // With next/head mocked the title tag renders inline
    const titleEl = document.querySelector("title");
    expect(titleEl?.textContent).toBe("My Custom Title");
  });

  it("renders the default title when no title prop is provided", () => {
    render(
      <Layout authPermission={undefined}>
        <span>content</span>
      </Layout>
    );
    const titleEl = document.querySelector("title");
    expect(titleEl?.textContent).toBe("Quala - PewPew Load Testing");
  });

  it("hides admin link when authPermission is undefined", () => {
    render(
      <Layout authPermission={undefined}>
        <span>content</span>
      </Layout>
    );
    expect(screen.queryByTestId("nav-admin")).not.toBeInTheDocument();
  });

  it("renders the Notes nav link", () => {
    render(
      <Layout authPermission={AuthPermission.User}>
        <span>content</span>
      </Layout>
    );
    expect(screen.getByTestId("nav-notes")).toBeInTheDocument();
  });

  describe("Quala header", () => {
    afterEach(() => {
      document.documentElement.removeAttribute("data-theme");
      window.localStorage.clear();
    });

    it("shows the koala mark, Quala and PewPew Load Testing, with no h1 in the header", () => {
      render(<Layout authPermission={AuthPermission.User}><span>content</span></Layout>);
      expect(screen.getByTestId("quala-mark")).toBeInTheDocument();
      expect(screen.getByText("Quala")).toBeInTheDocument();
      expect(screen.getByText("PewPew Load Testing")).toBeInTheDocument();
      expect(screen.getByTestId("nav-brand").querySelector("h1")).toBeNull();
    });

    it("gives every header SVG explicit width/height so an unstyled paint can't blow it up (PERF-5077)", () => {
      const expectSizedSvgs = (root: HTMLElement) => {
        const svgs = root.querySelectorAll("header svg");
        expect(svgs.length).toBeGreaterThan(1);
        for (const svg of Array.from(svgs)) {
          expect(svg.getAttribute("width")).toMatch(/^\d+$/);
          expect(svg.getAttribute("height")).toMatch(/^\d+$/);
        }
      };
      // otherControllers makes the environment selector (and its chevron) render
      document.documentElement.setAttribute("data-theme", "light");
      const { container } = render(
        <Layout authPermission={AuthPermission.User} otherControllers={{ Beta: { url: "https://beta.example.com/" } }}>
          <span>content</span>
        </Layout>
      );
      expect(screen.getByTestId("quala-mark")).toHaveAttribute("width", "30");
      expect(screen.getByTestId("quala-mark")).toHaveAttribute("height", "30");
      expect(screen.getByTestId("env-selector").querySelector("svg")).not.toBeNull();
      expectSizedSvgs(container);
      // Dark mode swaps the moon for the sun icon
      fireEvent.click(screen.getByTestId("theme-toggle"));
      expect(screen.getByTestId("theme-toggle")).toHaveAttribute("aria-label", "Switch to light mode");
      expectSizedSvgs(container);
    });

    it("underlines the nav link for the current page", () => {
      window.history.pushState({}, "", "/calendar");
      render(<Layout authPermission={AuthPermission.User}><span>content</span></Layout>);
      expect(screen.getByTestId("nav-calendar")).toHaveAttribute("aria-current", "page");
      expect(screen.getByTestId("nav-new-test")).not.toHaveAttribute("aria-current");
      window.history.pushState({}, "", "/");
    });

    it("underlines the current page on a CNAME host where BASE_PATH isn't in the URL", () => {
      const original = process.env.BASE_PATH;
      process.env.BASE_PATH = "/pewpew";
      window.history.pushState({}, "", "/calendar");
      try {
        render(<Layout authPermission={AuthPermission.User}><span>content</span></Layout>);
        expect(screen.getByTestId("nav-calendar")).toHaveAttribute("aria-current", "page");
      } finally {
        if (original === undefined) {
          delete process.env.BASE_PATH;
        } else {
          process.env.BASE_PATH = original;
        }
        window.history.pushState({}, "", "/");
      }
    });

    it("toggles between light and dark and remembers the choice", () => {
      document.documentElement.setAttribute("data-theme", "light");
      render(<Layout authPermission={AuthPermission.User}><span>content</span></Layout>);
      const toggle = screen.getByTestId("theme-toggle");
      expect(toggle).toHaveAttribute("aria-label", "Switch to dark mode");
      fireEvent.click(toggle);
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(window.localStorage.getItem("quala-theme")).toBe("dark");
      expect(toggle).toHaveAttribute("aria-label", "Switch to light mode");
      fireEvent.click(toggle);
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    });
  });

  describe("environment selector", () => {
    const otherControllers = {
      Beta: { url: "https://beta.example.com/", hover: "Beta environment" },
      Production: { url: "https://prod.example.com/" }
    };
    const renderLayout = (controllers: Record<string, { url: string; hover?: string }> = otherControllers) => render(
      <Layout authPermission={AuthPermission.User} otherControllers={controllers}>
        <span>content</span>
      </Layout>
    );

    it("parses the OTHER_CONTROLLERS setting, dropping bad entries", () => {
      const json = JSON.stringify({
        Dev: { url: "https://dev.example.com/", hover: "Dev controller" },
        Bad: { url: "javascript:alert(1)" },
        Missing: {}
      });
      expect(parseOtherControllers(json)).toEqual({ Dev: { url: "https://dev.example.com/", hover: "Dev controller" } });
      expect(parseOtherControllers("not json")).toEqual({});
      expect(parseOtherControllers("[1,2]")).toEqual({});
      expect(parseOtherControllers(undefined)).toEqual({});
    });

    it("builds the selector from the runtime OTHER_CONTROLLERS setting when no prop is passed", () => {
      runtimeConfig.OTHER_CONTROLLERS = JSON.stringify({ Dev: { url: "https://dev.example.com/" } });
      try {
        render(<Layout authPermission={AuthPermission.User}><span>content</span></Layout>);
        fireEvent.click(screen.getByTestId("env-selector"));
        expect(screen.getByTestId("nav-dev")).toHaveAttribute("href", "https://dev.example.com/");
      } finally {
        runtimeConfig.OTHER_CONTROLLERS = "";
      }
    });

    it("renders nothing when there are no other controllers", () => {
      renderLayout({});
      expect(screen.queryByTestId("env-selector")).not.toBeInTheDocument();
    });

    it("keeps the options hidden until the selector is opened", () => {
      renderLayout();
      const button = screen.getByTestId("env-selector");
      expect(button).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("nav-beta")).not.toBeInTheDocument();
      fireEvent.click(button);
      expect(button).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("nav-beta")).toBeInTheDocument();
      expect(screen.getByTestId("nav-production")).toBeInTheDocument();
    });

    it("links each option to its controller URL and closes when one is chosen", () => {
      renderLayout();
      fireEvent.click(screen.getByTestId("env-selector"));
      const option = screen.getByTestId("nav-beta");
      expect(option).toHaveAttribute("href", "https://beta.example.com/");
      expect(option).toHaveAttribute("title", "Beta environment");
      expect(screen.getByText("Beta Controller")).toBeInTheDocument();
      fireEvent.click(option);
      expect(screen.queryByTestId("env-menu")).not.toBeInTheDocument();
    });

    it("moves focus to the first option when opened and closes when focus leaves", () => {
      renderLayout();
      fireEvent.click(screen.getByTestId("env-selector"));
      expect(screen.getByTestId("nav-beta")).toHaveFocus();
      fireEvent.blur(screen.getByTestId("nav-production"), { relatedTarget: document.body });
      expect(screen.queryByTestId("env-menu")).not.toBeInTheDocument();
    });

    it("closes on Escape and on an outside click", () => {
      renderLayout();
      fireEvent.click(screen.getByTestId("env-selector"));
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("env-menu")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("env-selector"));
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("env-menu")).not.toBeInTheDocument();
    });

    it("moves between options with the arrow keys", () => {
      renderLayout();
      fireEvent.click(screen.getByTestId("env-selector"));
      const first = screen.getByTestId("nav-beta");
      const second = screen.getByTestId("nav-production");
      first.focus();
      fireEvent.keyDown(first, { key: "ArrowDown" });
      expect(second).toHaveFocus();
      fireEvent.keyDown(second, { key: "ArrowDown" });
      expect(first).toHaveFocus();
      fireEvent.keyDown(first, { key: "ArrowUp" });
      expect(second).toHaveFocus();
    });
  });

  describe("Phone layout", () => {
    it("makes the header controls at least 40x40px", () => {
      render(<Layout authPermission={AuthPermission.User} otherControllers={{ Dev: { url: "https://dev.example.com/" } }}><span>content</span></Layout>);
      const theme = phoneRule(screen.getByTestId("theme-toggle"));
      expect(theme).toContain("width:40px");
      expect(theme).toContain("height:40px");
      expect(phoneRule(screen.getByTestId("env-selector"))).toContain("height:40px");
      expect(phoneRule(screen.getByText("Yaml Creator"))).toContain("min-height:40px");
    });

    describe("global styles (pages/styles.css)", () => {
      const styles = readFileSync(resolve(process.cwd(), "pages/styles.css"), "utf8");
      const phone = styles.slice(styles.indexOf("@media (max-width: 639px)"));

      it("switch at the sm breakpoint token", () => {
        expect(phone).not.toBe(styles);
        expect(phone).toContain(`(max-width: ${breakpoints.sm - 1}px)`);
        expect(phone).toContain(belowSm);
      });

      it("keep media, code and controls inside the screen", () => {
        expect(phone).toMatch(/img, video, canvas, select, input, textarea \{\s*max-width: 100%;/);
        expect(phone).toMatch(/pre \{\s*max-width: 100%;\s*overflow-x: auto;/);
      });

      it("give buttons and selects a 40px touch target", () => {
        expect(phone).toMatch(new RegExp(`button, select[^{]*\\{\\s*min-height: ${minTouchTarget}px;`));
        expect(phone).toMatch(new RegExp(String.raw`button, select, input\[type="button"\][^{]*\{\s*min-width: ${minTouchTarget}px;`));
      });
    });
  });
});
