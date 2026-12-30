import { parse as parseCssSelector } from "css-what";
import { JSDOM } from "jsdom";

export interface HtmlSelection {
  readonly length: number;
  attr(name: string): string | undefined;
  text(): string;
  first(): HtmlSelection;
  toArray(): Element[];
  each(callback: (index: number, element: Element) => unknown): HtmlSelection;
  find(selector: string): HtmlSelection;
  children(selector?: string): HtmlSelection;
  closest(selector: string): HtmlSelection;
}

export interface HtmlDocumentQuery {
  (target: string | Element | HtmlSelection | null | undefined): HtmlSelection;
  text(): string;
}

function normalizeValidSelector(selector: string): string | null {
  const trimmed = String(selector || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = parseCssSelector(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.every((group) => group.length === 0)) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function safeQueryAll(root: ParentNode, selector: string): Element[] {
  const validSelector = normalizeValidSelector(selector);
  if (!validSelector) return [];
  try {
    return Array.from(root.querySelectorAll(validSelector));
  } catch {
    return [];
  }
}

function safeMatches(element: Element, selector: string): boolean {
  const validSelector = normalizeValidSelector(selector);
  if (!validSelector) return false;
  try {
    return element.matches(validSelector);
  } catch {
    return false;
  }
}

function safeClosest(element: Element, selector: string): Element | null {
  const validSelector = normalizeValidSelector(selector);
  if (!validSelector) return null;
  try {
    return element.closest(validSelector);
  } catch {
    return null;
  }
}

function isHtmlSelection(value: unknown): value is HtmlSelection {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as HtmlSelection).toArray === "function" &&
    typeof (value as HtmlSelection).attr === "function"
  );
}

function createSelection(elements: Element[]): HtmlSelection {
  const items = elements;

  const selection: HtmlSelection = {
    get length() {
      return items.length;
    },

    attr(name: string): string | undefined {
      if (items.length === 0) return undefined;
      const value = items[0].getAttribute(name);
      return value === null ? undefined : value;
    },

    text(): string {
      if (items.length === 0) return "";
      let combined = "";
      for (const element of items) {
        combined += element.textContent ?? "";
      }
      return combined;
    },

    first(): HtmlSelection {
      return items.length > 0 ? createSelection([items[0]]) : createSelection([]);
    },

    toArray(): Element[] {
      return [...items];
    },

    each(callback: (index: number, element: Element) => unknown): HtmlSelection {
      for (let index = 0; index < items.length; index += 1) {
        if (callback(index, items[index]) === false) break;
      }
      return selection;
    },

    find(selector: string): HtmlSelection {
      const seen = new Set<Element>();
      const matched: Element[] = [];
      for (const element of items) {
        for (const descendant of safeQueryAll(element, selector)) {
          if (seen.has(descendant)) continue;
          seen.add(descendant);
          matched.push(descendant);
        }
      }
      return createSelection(matched);
    },

    children(selector?: string): HtmlSelection {
      const seen = new Set<Element>();
      const matched: Element[] = [];
      for (const element of items) {
        for (const child of Array.from(element.children)) {
          if (selector !== undefined && !safeMatches(child, selector)) continue;
          if (seen.has(child)) continue;
          seen.add(child);
          matched.push(child);
        }
      }
      return createSelection(matched);
    },

    closest(selector: string): HtmlSelection {
      const seen = new Set<Element>();
      const matched: Element[] = [];
      for (const element of items) {
        const ancestor = safeClosest(element, selector);
        if (!ancestor || seen.has(ancestor)) continue;
        seen.add(ancestor);
        matched.push(ancestor);
      }
      return createSelection(matched);
    },
  };

  return selection;
}

export function loadHtmlDocument(html: string): HtmlDocumentQuery {
  const dom = new JSDOM(String(html ?? ""));
  const document = dom.window.document;

  const query = ((target: string | Element | HtmlSelection | null | undefined): HtmlSelection => {
    if (target == null) return createSelection([]);
    if (typeof target === "string") {
      return createSelection(safeQueryAll(document, target));
    }
    if (isHtmlSelection(target)) {
      return createSelection(target.toArray());
    }
    return createSelection([target]);
  }) as HtmlDocumentQuery;

  query.text = () => document.documentElement?.textContent ?? "";

  return query;
}
