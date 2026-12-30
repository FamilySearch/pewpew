// Test helpers for reading the CSS styled-components writes into the page (jsdom does not apply media queries)

const allCss = (): string => Array.from(document.querySelectorAll("style")).map((style) => style.textContent).join("\n");

/** The rules styled-components wrote inside the phone media query, `@media (max-width: 639px)` (belowSm) */
export function phoneCss (): string {
  const css = allCss();
  const blocks: string[] = [];
  const media = /@media \(max-width: ?639px\)\{/g;
  let match: RegExpExecArray | null;
  while ((match = media.exec(css))) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (depth > 0 && end < css.length) {
      if (css[end] === "{") {
        depth++;
      } else if (css[end] === "}") {
        depth--;
      }
      end++;
    }
    blocks.push(css.slice(match.index + match[0].length, end - 1));
  }
  return blocks.join("\n");
}

const declarationsFor = (css: string, el: Element): string => Array.from(el.classList)
  .map((cls) => new RegExp(String.raw`\.${cls}\{([^}]*)\}`).exec(css)?.[1] ?? "")
  .join("");

/** The declarations that apply to an element (through any of its classes) on a phone */
export const phoneRule = (el: Element): string => declarationsFor(phoneCss(), el);

/** The declarations that apply to an element (through any of its classes) on every screen. Includes phone rules too. */
export const anyRule = (el: Element): string => declarationsFor(allCss(), el);
