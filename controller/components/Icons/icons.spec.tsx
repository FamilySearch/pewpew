import { CHEVRON_PATH, dropdownGeometry } from "../../src/theme/tokens";
import { ChevronIcon, DeleteIcon, DisclosureChevron, EyeIcon, PlusIcon } from ".";
import { join, relative } from "path";
import { readFileSync, readdirSync } from "fs";
import { render } from "@testing-library/react";

const repoRoot = join(__dirname, "../..");

/** Every app source file (components and pages), so the triangle check covers the whole UI */
const appSourceFiles = (): string[] =>
  ["components", "pages"].flatMap((dir: string) =>
    (readdirSync(join(repoRoot, dir), { recursive: true }) as string[])
      .filter((file: string) => /\.(tsx?|css)$/.test(file))
      .map((file: string) => join(repoRoot, dir, file))
      // This file names the glyphs as samples below
      .filter((file: string) => file !== __filename)
  );

// The solid triangles U+25B2-U+25C5
// (up, right, pointer, down, left, small variants), the same as HTML entities, and the double-arrow entities
const TRIANGLE = new RegExp(
  `[${String.fromCodePoint(0x25B2)}-${String.fromCodePoint(0x25C5)}]|&#96[5-6][0-9];|&#x25[bBcC][0-9a-fA-F];|&[udlr]Arr;`
);

describe("Icons", () => {
  it("draws the shared chevron at the Quala Select size", () => {
    const { container } = render(<ChevronIcon />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-icon", "chevron");
    expect(svg).toHaveAttribute("width", String(dropdownGeometry.chevronSize));
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg.querySelector("path")).toHaveAttribute("d", CHEVRON_PATH);
  });

  it("points the disclosure chevron down when closed and up when open", () => {
    const { container, rerender } = render(<DisclosureChevron expanded={false} />);
    const svg = () => container.querySelector("svg")!;
    expect(svg()).toHaveAttribute("data-expanded", "false");
    expect(svg().style.transform).toBe("");
    rerender(<DisclosureChevron expanded={true} style={{ color: "red" }} />);
    expect(svg()).toHaveAttribute("data-expanded", "true");
    expect(svg().style.transform).toBe("rotate(180deg)");
    expect(svg().style.color).toBe("red");
  });

  it("draws an eye for view actions", () => {
    const { container } = render(<EyeIcon className="x" />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-icon", "eye");
    expect(svg).toHaveClass("x");
    expect(svg.querySelector("circle")).not.toBeNull();
  });

  it("still draws the delete and plus icons", () => {
    expect(render(<DeleteIcon />).container.querySelector("svg")).not.toBeNull();
    expect(render(<PlusIcon />).container.querySelector("svg")).not.toBeNull();
  });

  it("leaves no solid triangle toggle glyphs anywhere in the app", () => {
    const offenders = appSourceFiles()
      .filter((file: string) => TRIANGLE.test(readFileSync(file, "utf8")))
      .map((file: string) => relative(repoRoot, file));
    expect(offenders).toEqual([]);
  });

  it("catches each triangle form the check is meant to find", () => {
    for (const sample of ["▲", "▶", "▸", "►", "▼", "▾", "◀", "&#9662;", "&#x25BC;", "&dArr;", "&uArr;"]) {
      expect(TRIANGLE.test(sample)).toBe(true);
    }
    for (const sample of ["&#9679;", "&#9745;", "Expand", "chevron"]) {
      expect(TRIANGLE.test(sample)).toBe(false);
    }
  });
});
