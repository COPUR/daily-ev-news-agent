import { describe, expect, it } from "vitest";
import { loadHtmlDocument } from "../src/infrastructure/html/htmlDocumentParser.js";

describe("htmlDocumentParser (JSDOM-backed HTML query adapter)", () => {
  it("loads HTML, decodes entities in root text, and handles empty input safely", () => {
    const $ = loadHtmlDocument("<div>SolarSarj &amp; EV <strong>Tarifeler</strong></div>");
    expect($.text().trim()).toBe("SolarSarj & EV Tarifeler");

    const $empty = loadHtmlDocument("");
    expect($empty.text()).toBe("");
    expect($empty("body").text()).toBe("");
    expect($empty("meta[name='missing']").attr("content")).toBeUndefined();
  });

  it("queries elements, attributes, text, first, toArray, and each with early exit", () => {
    const html = `
      <html>
        <head>
          <title>EV Charging News</title>
          <link rel="alternate" type="application/rss+xml" href="/rss/articles/all/" />
          <meta property="article:published_time" content="2026-12-30T10:00:00Z" />
        </head>
        <body>
          <a href="/story-1">First</a>
          <a href="/story-2">Second</a>
          <a href="/story-3">Third</a>
        </body>
      </html>
    `;
    const $ = loadHtmlDocument(html);

    expect($("title").first().text()).toBe("EV Charging News");
    expect($("meta[property='article:published_time']").attr("content")).toBe("2026-12-30T10:00:00Z");
    expect($("link[rel='alternate'][type*='rss']").attr("href")).toBe("/rss/articles/all/");
    expect($("a[href]").length).toBe(3);
    expect($("a[href]").toArray()).toHaveLength(3);
    expect($("a[href]").first().text()).toBe("First");
    expect($("a[href]").text()).toBe("FirstSecondThird");

    const visited: string[] = [];
    $("a[href]").each((index, el) => {
      visited.push(`${index}:${$(el).attr("href")}`);
      if (index === 1) return false;
      return undefined;
    });
    expect(visited).toEqual(["0:/story-1", "1:/story-2"]);
  });

  it("supports find, children, closest, and selection/null wrapping", () => {
    const html = `
      <div class="card">
        <div class="row">
          <div>AC Soket</div>
          <div>9,99 TL/kWh</div>
          <span>ignored</span>
        </div>
        <article>
          <time datetime="2026-12-30T08:30:00Z">Dec 30</time>
          <p><a class="story-link" href="https://example.com/ev">Read more</a></p>
        </article>
      </div>
    `;
    const $ = loadHtmlDocument(html);

    const card = $("div.card").first();
    const row = card.find("div.row").first();
    const directDivTexts = row
      .children("div")
      .toArray()
      .map((node) => $(node).text().trim());
    expect(directDivTexts).toEqual(["AC Soket", "9,99 TL/kWh"]);
    expect(row.children().length).toBe(3);

    const linkNode = $("a.story-link").toArray()[0];
    const articleContainer = $(linkNode).closest("article");
    expect(articleContainer.length).toBe(1);
    expect(articleContainer.find("time[datetime]").first().attr("datetime")).toBe("2026-12-30T08:30:00Z");
    expect($(linkNode).closest("section").length).toBe(0);

    // Deduplicated descendant, child, and closest queries across overlapping selections
    expect($("div.card, div.row").find("span").length).toBe(1);
    expect($("div.row, div.row").children().length).toBe(3);
    expect($("div.row, div.row").children("div").length).toBe(2);
    expect($("a.story-link, time").closest("article").length).toBe(1);

    // Null/empty/invalid selector safety & empty selection methods
    const empty = $(null);
    expect(empty.length).toBe(0);
    expect(empty.first().length).toBe(0);
    expect(empty.text()).toBe("");
    expect(empty.attr("href")).toBeUndefined();
    expect(empty.find("").length).toBe(0);
    expect(row.children("").length).toBe(0);
    expect($(linkNode).closest("").length).toBe(0);
    expect($("").length).toBe(0);
    expect($(undefined).length).toBe(0);
    expect($(articleContainer).length).toBe(1);
    expect($(":::invalid-selector").length).toBe(0);
    expect(card.find(":::invalid-selector").length).toBe(0);
    expect(row.children(":::invalid-selector").length).toBe(0);
    expect($(linkNode).closest(":::invalid-selector").length).toBe(0);
  });

  it("never executes scripts embedded in untrusted HTML", () => {
    const markerKey = "__den_html_parser_script_executed__";
    const html = `<html><body><script>globalThis.${markerKey} = true;</script><p>Safe</p></body></html>`;
    const $ = loadHtmlDocument(html);
    expect($("p").text()).toBe("Safe");
    expect((globalThis as Record<string, unknown>)[markerKey]).toBeUndefined();
  });
});
