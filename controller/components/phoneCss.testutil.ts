// Test helpers for reading the CSS styled-components writes into the page (jsdom does not apply media queries)
import { belowSm } from "../src/theme/tokens";

const allCss = (): string => Array.from(document.querySelectorAll("style")).map((style) => style.textContent).join("\n");

/** Matches `@media <query>{` as styled-components writes it (it may drop the space after the colon) */
const mediaRegExp = (query: string): RegExp =>
  new RegExp("@media " + query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/: /g, ": ?") + "\\{", "g");

/** The rules styled-components wrote inside `@media <query>`, e.g. `@media (max-width: 768px)` */
export function mediaCss (query: string): string {
  const css = allCss();
  const blocks: string[] = [];
  const media = mediaRegExp(query);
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

/** The rules styled-components wrote inside the phone media query (`@media ${belowSm}`) */
export const phoneCss = (): string => mediaCss(belowSm);

/** Every declaration block for any of the element's classes, overrides included */
const declarationsFor = (css: string, el: Element): string => Array.from(el.classList)
  .map((cls) => Array.from(css.matchAll(new RegExp(String.raw`\.${cls}\{([^}]*)\}`, "g")), (match) => match[1]).join(""))
  .join("");

/** The declarations that apply to an element (through any of its classes) inside `@media <query>` */
export const mediaRule = (query: string, el: Element): string => declarationsFor(mediaCss(query), el);

/** The declarations that apply to an element (through any of its classes) on a phone */
export const phoneRule = (el: Element): string => declarationsFor(phoneCss(), el);

/** The declarations that apply to an element (through any of its classes) on every screen. Includes phone rules too. */
export const anyRule = (el: Element): string => declarationsFor(allCss(), el);
