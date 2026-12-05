vi.mock("../../src/authclient", () => ({
  logout: vi.fn()
}));
vi.mock("../../src/runtimeConfig", () => ({
  useRuntimeConfig: () => ({ HIDE_ENVIRONMENT: "" })
}));
vi.mock("next/head", () => ({ default: ({ children }: any) => <>{children}</> }));
vi.mock("next/link", () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

import { fireEvent, render, screen } from "@testing-library/react";
import { AuthPermission } from "../../types";
import Layout from ".";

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
    expect(titleEl?.textContent).toBe("PewPew as a Service - Run your load tests!");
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

  it("renders other controllers when provided", () => {
    const otherControllers = {
      beta: { url: "https://beta.example.com", hover: "Beta Controller" }
    };
    render(
      <Layout authPermission={AuthPermission.User} otherControllers={otherControllers}>
        <span>content</span>
      </Layout>
    );
    expect(screen.getByTestId("nav-beta")).toBeInTheDocument();
  });
});
