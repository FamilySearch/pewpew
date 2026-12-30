import {
  API_LOGOUT,
  AuthPermission,
  PAGE_ADMIN,
  PAGE_CALENDAR,
  PAGE_NOTES,
  PAGE_START_TEST,
  PAGE_TEST_HISTORY
} from "../../types";
import React, { useEffect, useRef, useState } from "react";
import { ThemeName, belowSm, minTouchTarget, setTheme, themeCss } from "../../src/theme/tokens";
import { formatAssetHref, formatPageHref, getBasePath } from "../../src/clientutil";
import styled, { createGlobalStyle } from "styled-components";
import Head from "next/head";
import Link from "next/link";
import type { Route } from "next";
import { logout as authLogout } from "../../src/authclient";
import { useRuntimeConfig } from "../../src/runtimeConfig";
import useThemeName from "../../src/theme/useThemeName";

export const PAGE_YAML_WRITER: string = "https://familysearch.github.io/pewpew/viewer/yaml.html";

export type OtherControllers = Record<string, {
    url: string;
    hover?: string;
  }>;

export const OTHER_CONTROLLERS_DEFAULT: OtherControllers = {
  // This can be populated if you have multiple controllers to link to them,
  // or set the OTHER_CONTROLLERS environment variable (JSON) per deployment
};

/**
 * Parses the OTHER_CONTROLLERS runtime setting. Bad JSON, non-objects and entries without an http(s)
 * url are dropped, so a typo in the setting hides the selector instead of breaking the page.
 */
export function parseOtherControllers (json: string | undefined): OtherControllers {
  const result: OtherControllers = {};
  if (!json) {
    return result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return result;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return result;
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const { url, hover } = (value ?? {}) as { url?: unknown; hover?: unknown };
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      result[name] = { url, hover: typeof hover === "string" ? hover : undefined };
    }
  }
  return result;
}

// Quala base styles. Every color is a CSS variable from src/theme/tokens.ts, so the light/dark
// switch is just the data-theme attribute on <html>.
export const GlobalStyle = createGlobalStyle`
  ${themeCss()}
  html, body {
    margin: 0;
  }
  body {
    background-color: var(--paper);
    color: var(--ink-800);
    font-family: var(--font);
    font-size: 14px;
    line-height: 1.5;
    text-align: left;
    -webkit-font-smoothing: antialiased;
    transition: background-color .2s, color .2s;
  }
  @media (min-width: 640px) {
    body {
      font-size: 16px;
    }
  }
  h1, h2, h3 {
    color: var(--ink-900);
    letter-spacing: -0.01em;
  }
  input, select, option, button, textarea {
    background-color: var(--surface);
    color: var(--ink-800);
    font-family: inherit;
    font-size: 13px;
  }
  input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), select, textarea {
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    padding: 6px 10px;
  }
  input:focus, select:focus, textarea:focus {
    outline: none;
    border-color: var(--euc-500);
    box-shadow: 0 0 0 3px var(--euc-100);
  }
  ::placeholder {
    color: var(--ink-400);
  }
  :focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
  code, pre, kbd {
    font-family: var(--mono);
  }
  ul {
    text-align: left;
  }
  /* Body links keep the default underline so they aren't told apart by colour alone.
     Nav, brand and card links opt out in their own styles. */
  a, a:visited {
    color: var(--euc-700);
    font-weight: 500;
  }
  /* Keep jump targets (scrollIntoView, #hash) clear of the sticky header */
  html {
    scroll-padding-top: calc(var(--hdr-h) + 8px);
  }
  @media (max-width: 639px) {
    html {
      scroll-padding-top: 0;
    }
  }
`;

const Root = styled.div`
  min-height: 100vh;
  background-color: var(--paper);
`;

const Header = styled.header`
  position: sticky;
  top: 0;
  z-index: 8;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 24px;
  min-height: var(--hdr-h);
  padding: 0 24px;
  background-color: var(--hdr-bg);
  color: var(--hdr-fg);
  border-bottom: 1px solid var(--hdr-border);
  font-size: 14px;
  @media (max-width: 639px) {
    position: static;
    padding: 8px 16px;
  }
`;

const Brand = styled.a`
  display: flex;
  align-items: center;
  gap: 10px;
  &, &:visited, &:hover {
    color: var(--hdr-strong);
    text-decoration: none;
  }
  svg {
    width: 30px;
    height: 30px;
    flex: none;
  }
`;

const BrandWord = styled.span`
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.02em;
`;

const BrandSub = styled.span`
  font-size: 11px;
  font-weight: 400;
  letter-spacing: .02em;
  color: var(--hdr-muted);
  border-left: 1px solid var(--hdr-line);
  padding-left: 10px;
  margin-left: 2px;
  @media (max-width: 639px) {
    display: none;
  }
`;

const Nav = styled.nav`
  display: flex;
  align-self: stretch;
  flex-wrap: wrap;
  gap: 4px;
`;

const HeaderRight = styled.div`
  margin-left: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
`;

const NavAnchor = styled.a<{ $active?: boolean }>`
  display: flex;
  align-items: center;
  min-height: var(--hdr-h);
  padding: 0 12px;
  border-bottom: 2px solid ${({ $active }) => $active ? "var(--euc-500)" : "transparent"};
  font-weight: 500;
  white-space: nowrap;
  &, &:visited {
    color: ${({ $active }) => $active ? "var(--hdr-strong)" : "var(--hdr-muted)"};
    text-decoration: none;
  }
  &:hover {
    color: var(--hdr-strong);
    text-decoration: none;
  }
  svg {
    width: 14px;
    height: 14px;
  }
`;

const HeaderLink = styled.a`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 6px;
  font-size: 13px;
  font-weight: 500;
  &, &:visited, &:hover {
    text-decoration: none;
  }
  &, &:visited {
    color: var(--hdr-muted);
  }
  &:hover {
    color: var(--hdr-strong);
  }
  svg {
    width: 14px;
    height: 14px;
  }
  @media ${belowSm} {
    height: auto;
    min-height: ${minTouchTarget}px;
  }
`;

const EnvWrap = styled.div`
  position: relative;
`;

const EnvButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--hdr-line);
  background-color: var(--hdr-ctl);
  color: var(--hdr-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  &:hover, &[aria-expanded="true"] {
    color: var(--hdr-strong);
    border-color: var(--hdr-ctl-hover);
  }
  svg {
    width: 14px;
    height: 14px;
    transition: transform .15s;
  }
  &[aria-expanded="true"] svg {
    transform: rotate(180deg);
  }
  @media ${belowSm} {
    height: ${minTouchTarget}px;
  }
`;

const EnvMenu = styled.div`
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 20;
  min-width: 200px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background-color: var(--surface);
  box-shadow: var(--shadow-2);
`;

const EnvOption = styled.a`
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 8px 10px;
  border-radius: 4px;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  &, &:visited, &:hover {
    color: var(--ink-900);
    text-decoration: none;
  }
  &:hover, &:focus-visible {
    background-color: var(--hover-surface);
  }
  small {
    font-weight: 400;
    font-size: 12px;
    color: var(--ink-500);
  }
`;

const ThemeButton = styled.button`
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  padding: 0;
  border-radius: var(--radius-sm);
  border: 1px solid var(--hdr-line);
  background-color: var(--hdr-ctl);
  color: var(--hdr-chev);
  cursor: pointer;
  &:hover {
    color: var(--hdr-strong);
    border-color: var(--hdr-ctl-hover);
  }
  svg {
    width: 16px;
    height: 16px;
  }
  @media ${belowSm} {
    width: ${minTouchTarget}px;
    height: ${minTouchTarget}px;
  }
`;

const Main = styled.main`
  max-width: 1360px;
  margin: 0 auto;
  padding: 24px 24px 96px;
  display: flex;
  flex-flow: column wrap;
  align-content: stretch;
  @media (max-width: 639px) {
    padding: 16px 16px 96px;
  }
`;

/** The Quala robot koala mark, from the approved mockup */
export const QualaMark = () => (
  // width/height attributes keep the mark small even if the page paints before its CSS (PERF-5077)
  <svg viewBox="0 0 64 64" width="30" height="30" aria-hidden="true" data-testid="quala-mark">
    <path d="M32 15V9.6" stroke="#9C8F7C" strokeWidth="2.5" strokeLinecap="round" />
    <rect x="28.3" y="2.3" width="7.4" height="7.4" rx="0.6" fill="#FFFFFF" stroke="#6A9A7B" strokeWidth="2.2" />
    {[13.5, 50.5].map((cx) => (
      <g key={cx}>
        <rect x={cx - 10.5} y="12.5" width="21" height="21" rx="5" fill="#E9E4D9" stroke="#1C1F22" strokeWidth="2.5" />
        <rect x={cx - 5.6} y="17.4" width="11.2" height="11.2" rx="2.8" fill="#A9C9B2" stroke="#3F6650" strokeWidth="1.2" />
        <rect x={cx - 2.1} y="20.9" width="4.2" height="4.2" rx="1.1" fill="#3F6650" />
      </g>
    ))}
    <rect x="14" y="15" width="36" height="40" rx="17" fill="#F4F0E6" stroke="#1C1F22" strokeWidth="2.5" />
    <path d="M32 16v4.5" stroke="#A9AEB2" strokeWidth="1.4" strokeLinecap="round" />
    <rect x="18.5" y="27" width="27" height="9.5" rx="4.75" fill="#1C1F22" />
    <circle cx="25.5" cy="31.75" r="2.3" fill="#9FE0B4" />
    <circle cx="38.5" cy="31.75" r="2.3" fill="#9FE0B4" />
    <rect x="26.5" y="38.5" width="11" height="11.5" rx="5.5" fill="#383D42" />
    <rect x="29" y="40.4" width="3" height="3.6" rx="1.5" fill="#fff" opacity=".35" />
    <circle cx="19.6" cy="44.5" r="1.3" fill="#A9AEB2" />
    <circle cx="44.4" cy="44.5" r="1.3" fill="#A9AEB2" />
  </svg>
);

// width/height attributes are the unstyled fallback size; the styled-components rules still set the real size
const iconProps = { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
const MoonIcon = () => <svg {...iconProps}><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" /></svg>;
const SunIcon = () => <svg {...iconProps}><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" /></svg>;
const ChevronIcon = () => <svg {...iconProps}><path d="M6 9l6 6 6-6" /></svg>;
const ExternalIcon = () => <svg {...iconProps}><path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" /></svg>;
const LogoutIcon = () => <svg {...iconProps}><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" /></svg>;

/**
 * Environment selector: a button that opens a menu with one link per other controller. Choosing an
 * option follows its link to that controller's URL. Closes on Escape, an outside click or a choice,
 * and the arrow keys move between options.
 */
export const EnvironmentSelector = ({ controllers }: { controllers: OtherControllers }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const entries = Object.entries(controllers);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onPointer = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    // Every way of opening (click, Enter, Space, ArrowDown) lands focus in the menu
    wrapRef.current?.querySelector<HTMLElement>("[role='menuitem']")?.focus();
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (entries.length === 0) {
    return null;
  }

  const moveFocus = (event: React.KeyboardEvent<HTMLElement>, step: 1 | -1) => {
    event.preventDefault();
    const items = Array.from(wrapRef.current?.querySelectorAll<HTMLElement>("[role='menuitem']") ?? []);
    if (items.length === 0) {
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + step + items.length) % items.length]?.focus();
  };

  return (
    <EnvWrap
      ref={wrapRef}
      onBlur={(event: React.FocusEvent<HTMLDivElement>) => {
        // Close when focus leaves the selector (e.g. tabbing past the last option)
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <EnvButton
        ref={buttonRef}
        type="button"
        data-testid="env-selector"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch to another controller"
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            setOpen(true);
            event.preventDefault();
          }
        }}
      >
        Environment <ChevronIcon />
      </EnvButton>
      {open && (
        <EnvMenu role="menu" aria-label="Controllers" data-testid="env-menu">
          {entries.map(([name, data]) => (
            <EnvOption
              key={name}
              role="menuitem"
              data-testid={`nav-${name.toLowerCase()}`}
              href={data.url}
              title={data.hover}
              onClick={() => setOpen(false)}
              onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => {
                if (event.key === "ArrowDown") { moveFocus(event, 1); }
                if (event.key === "ArrowUp") { moveFocus(event, -1); }
              }}
            >
              {name} Controller
              {data.hover && <small>{data.hover}</small>}
            </EnvOption>
          ))}
        </EnvMenu>
      )}
    </EnvWrap>
  );
};

/** Light/dark switch. The choice is stored in localStorage; with none stored the OS preference wins. */
export const ThemeToggle = () => {
  // Rendered as light on the server; the real theme is read after mount so hydration matches.
  const theme = useThemeName();
  const next: ThemeName = theme === "dark" ? "light" : "dark";
  return (
    <ThemeButton type="button" data-testid="theme-toggle" aria-label={`Switch to ${next} mode`} title={`Switch to ${next} mode`} onClick={() => setTheme(next)}>
      {theme === "dark" ? <SunIcon /> : <MoonIcon />}
    </ThemeButton>
  );
};

interface NavLinkProps {
  href: Route;
  title: string;
  active?: boolean;
  onClick?: () => void;
  "data-testid": string;
  children: React.ReactNode;
}

const NavLink = ({ href, title, active, onClick, "data-testid": dataTestId, children }: NavLinkProps) => (
  // https://nextjs.org/docs/messages/invalid-new-link-with-extra-anchor
  <Link href={href} as={formatPageHref(href)} title={title} legacyBehavior passHref>
    <NavAnchor href={formatPageHref(href)} title={title} data-testid={dataTestId} onClick={onClick} $active={active} aria-current={active ? "page" : undefined}>
      {children}
    </NavAnchor>
  </Link>
);

// We need the AuthPermission to know if we should show the admin page link.
export interface LayoutProps {
  title?: string;
  children: any;
  authPermission: AuthPermission | undefined;
  otherControllers?: OtherControllers;
}

export const Layout = ({
    title = "Quala - PewPew Load Testing",
    children,
    authPermission,
    otherControllers
  }: LayoutProps) => {
    const { HIDE_ENVIRONMENT, OTHER_CONTROLLERS } = useRuntimeConfig();
    // A prop wins (stories, tests); otherwise the built-in list plus the OTHER_CONTROLLERS setting
    otherControllers ??= { ...OTHER_CONTROLLERS_DEFAULT, ...parseOtherControllers(OTHER_CONTROLLERS) };
    const [currentPage, setCurrentPage] = useState<string>();
    const visibleControllers: OtherControllers = {};
    for (const [name, data] of Object.entries(otherControllers)) {
      if (data && !HIDE_ENVIRONMENT?.toLowerCase().includes(name.toLowerCase())) {
        visibleControllers[name] = data;
      }
    }

    // There seems to be a bug when using our LinkButton that when the button goes
    // to "/" it removes the "/" from the url and refresh breaks if there is a query param
    // Ctrl-click keeps the trailing slash, but the click routing removes it.
    // Two possible fixes. 1) Fix the routing in nginx. I don't think we can fix the routing by
    // re-adding the trailing slash since it's on the familysearch routing. we get a 301 without the query param on refresh
    // 2) On the client-side check if we're at the root
    // And re-write the url without causing a redirect to add back in the "/"
    // 3) https://nextjs.org/docs/api-reference/next.config.js/trailing-slash doesn't work.
    // https://github.com/vercel/next.js/issues/22122 and it then removes our basepath when redirecting to the /
    useEffect(() => {
      const basePath = getBasePath();
      // This is solution (2). If we have a basepath and it doesn't have a trailing slash add it
      if (basePath && basePath === window.location.pathname) {
        const newLoc = `${window.location.origin}${window.location.pathname}/${window.location.search}`;
        // console.log(`changing ${window.location.href} to ${newLoc}`);
        window.history.replaceState(null, title, newLoc);
      }
      // The page this is, for the nav underline. Read after mount so the server render matches.
      // On a CNAME host BASE_PATH is set but isn't in the pathname, so only strip it when present.
      const { pathname } = window.location;
      setCurrentPage((basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname) || "/");
    });

    return (
    <React.Fragment>
      <Head>
        <title>{title}</title>
        <link rel="apple-touch-icon" sizes="180x180" href={formatAssetHref("/img/apple-touch-icon.png")}/>
        <link rel="icon" type="image/svg+xml" href={formatAssetHref("/img/quala-icon.svg")}/>
        <link rel="icon" type="image/png" sizes="32x32" href={formatAssetHref("/img/favicon-32x32.png")}/>
        <link rel="icon" type="image/png" sizes="16x16" href={formatAssetHref("/img/favicon-16x16.png")}/>
        <link rel="manifest" href={formatAssetHref("/img/site.webmanifest")}/>
        <link rel="mask-icon" href={formatAssetHref("/img/safari-pinned-tab.svg")} color="#1C1F22"/>
        <link rel="shortcut icon" href={formatAssetHref("/img/favicon.ico")}/>
        <meta name="msapplication-TileColor" content="#1C1F22"/>
        <meta name="msapplication-config" content="/img/browserconfig.xml"/>
        <meta name="theme-color" content="#1C1F22"/>
      </Head>
      <Root id="root">
        <Header>
          <Link href={PAGE_TEST_HISTORY} as={formatPageHref(PAGE_TEST_HISTORY)} legacyBehavior passHref>
            <Brand href={formatPageHref(PAGE_TEST_HISTORY)} title="PewPew test history" data-testid="nav-brand">
              <QualaMark />
              <BrandWord>Quala</BrandWord>
              <BrandSub>PewPew Load Testing</BrandSub>
            </Brand>
          </Link>
          <Nav aria-label="Primary">
            <NavLink data-testid="nav-new-test" href={PAGE_START_TEST} title="Start a new load test" active={currentPage === PAGE_START_TEST}>New Test</NavLink>
            <NavLink data-testid="nav-test-history" href={PAGE_TEST_HISTORY} title="View the test history or search for a test" active={currentPage === PAGE_TEST_HISTORY}>Test History</NavLink>
            <NavLink data-testid="nav-calendar" href={PAGE_CALENDAR} title="View the test calendar" active={currentPage === PAGE_CALENDAR}>Calendar</NavLink>
            <NavLink data-testid="nav-notes" href={PAGE_NOTES} title="Browse and edit test notes" active={currentPage === PAGE_NOTES}>Notes</NavLink>
            {authPermission === AuthPermission.Admin &&
              <NavLink data-testid="nav-admin" href={PAGE_ADMIN} title="Manage the pewpew versions" active={currentPage === PAGE_ADMIN}>Admin</NavLink>
            }
          </Nav>
          <HeaderRight>
            <HeaderLink href={PAGE_YAML_WRITER} title="Create a PewPew YAML load test (opens in a new tab)" target="_blank" rel="noopener noreferrer">
              Yaml Creator <ExternalIcon />
            </HeaderLink>
            <EnvironmentSelector controllers={visibleControllers} />
            <ThemeToggle />
            <NavLink data-testid="nav-logout" href={API_LOGOUT} title="Log out of the controller" onClick={() => authLogout()}>
              <LogoutIcon />&nbsp;Logout
            </NavLink>
          </HeaderRight>
        </Header>
        <Main className="index">
          {children}
        </Main>
      </Root>
    </React.Fragment>
    );
  };

export default Layout;
