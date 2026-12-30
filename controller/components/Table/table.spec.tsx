import { Cell, FlexTable, HtmlTable, HtmlTableScroll, HtmlTd, HtmlTh, HtmlTr, Row, SmallCell } from ".";
import { anyRule, phoneRule } from "../phoneCss.testutil";
import { render, screen } from "@testing-library/react";

describe("Table Components", () => {
  it("HtmlTableScroll lets a wide HtmlTable scroll sideways on a phone instead of widening the page", () => {
    render(
      <HtmlTableScroll data-testid="table-scroll">
        <HtmlTable data-testid="wide-table"><tbody><tr><td>cell</td></tr></tbody></HtmlTable>
      </HtmlTableScroll>
    );
    const rule = phoneRule(screen.getByTestId("table-scroll"));
    expect(rule).toContain("max-width:100%");
    expect(rule).toContain("overflow-x:auto");
  });

  it("HtmlTable stays a table on a phone so it keeps its table semantics", () => {
    render(<HtmlTable data-testid="wide-table"><tbody><tr><td>cell</td></tr></tbody></HtmlTable>);
    const table = screen.getByTestId("wide-table");
    expect(anyRule(table)).not.toContain("display:block");
    expect(screen.getByRole("table")).toBe(table);
  });

  describe("FlexTable", () => {
    it("renders children", () => {
      render(<FlexTable>Table content</FlexTable>);
      expect(screen.getByText("Table content")).toBeInTheDocument();
    });

    it("renders in the DOM", () => {
      const { container } = render(<FlexTable>check</FlexTable>);
      expect(container.firstChild).toBeInTheDocument();
    });
  });

  describe("Row", () => {
    it("renders children", () => {
      render(<Row>Row content</Row>);
      expect(screen.getByText("Row content")).toBeInTheDocument();
    });

    it("renders multiple cells as children", () => {
      render(
        <Row>
          <Cell>Cell 1</Cell>
          <Cell>Cell 2</Cell>
        </Row>
      );
      expect(screen.getByText("Cell 1")).toBeInTheDocument();
      expect(screen.getByText("Cell 2")).toBeInTheDocument();
    });
  });

  describe("Cell", () => {
    it("renders children", () => {
      render(<Cell>Cell content</Cell>);
      expect(screen.getByText("Cell content")).toBeInTheDocument();
    });
  });

  describe("SmallCell", () => {
    it("renders children", () => {
      render(<SmallCell>Small cell</SmallCell>);
      expect(screen.getByText("Small cell")).toBeInTheDocument();
    });
  });

  describe("HtmlTable / HtmlTh / HtmlTd / HtmlTr", () => {
    it("renders a complete table structure with header and data cells", () => {
      render(
        <HtmlTable>
          <thead>
            <HtmlTr>
              <HtmlTh>Name</HtmlTh>
              <HtmlTh>Status</HtmlTh>
            </HtmlTr>
          </thead>
          <tbody>
            <HtmlTr>
              <HtmlTd>test-run-01</HtmlTd>
              <HtmlTd>passed</HtmlTd>
            </HtmlTr>
          </tbody>
        </HtmlTable>
      );
      expect(screen.getByText("Name")).toBeInTheDocument();
      expect(screen.getByText("Status")).toBeInTheDocument();
      expect(screen.getByText("test-run-01")).toBeInTheDocument();
      expect(screen.getByText("passed")).toBeInTheDocument();
    });

    it("renders HtmlTh as a th element", () => {
      render(
        <HtmlTable>
          <thead>
            <HtmlTr>
              <HtmlTh>Column Header</HtmlTh>
            </HtmlTr>
          </thead>
        </HtmlTable>
      );
      const header = screen.getByText("Column Header");
      expect(header.tagName.toLowerCase()).toBe("th");
    });

    it("renders HtmlTd as a td element", () => {
      render(
        <HtmlTable>
          <tbody>
            <HtmlTr>
              <HtmlTd>Cell Data</HtmlTd>
            </HtmlTr>
          </tbody>
        </HtmlTable>
      );
      const cell = screen.getByText("Cell Data");
      expect(cell.tagName.toLowerCase()).toBe("td");
    });

    it("renders HtmlTr as a tr element", () => {
      const { container } = render(
        <HtmlTable>
          <tbody>
            <HtmlTr>
              <HtmlTd>row data</HtmlTd>
            </HtmlTr>
          </tbody>
        </HtmlTable>
      );
      const rows = container.querySelectorAll("tr");
      expect(rows.length).toBeGreaterThan(0);
    });
  });
});
