import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../public/dashboard/app.js", import.meta.url), "utf8");
const start = source.indexOf("async function refreshMediaPipeline()");
const end = source.indexOf("function bindMediaPipeline()", start);
const fnSource = source.slice(start, end);

async function render(runs: unknown[]) {
  const dom = new JSDOM(`<pre id="mediaPipelineSettings"></pre><div id="mediaPipelineRuns"></div>`, { runScripts: "outside-only" });
  const win = dom.window as unknown as Record<string, unknown> & { eval: (code: string) => unknown; document: Document };
  win.fetch = async (url: string) => ({
    json: async () => (url.endsWith("/stages") ? { stages: ["news"], publishDefault: "disabled", settings: {} } : { data: runs }),
  });
  win.eval(`${fnSource}; window.__refresh = refreshMediaPipeline;`);
  await (win.__refresh as () => Promise<void>)();
  return win.document.getElementById("mediaPipelineRuns") as HTMLElement;
}

describe("dashboard media pipeline runs render worker data as text (CWE-79)", () => {
  it("does not interpret HTML from run ids, statuses, stage names or output paths", async () => {
    const evil = `<img src=x onerror="window.__pwned=1">`;
    const el = await render([
      { id: `mpr_1${evil}`, status: `failed${evil}`, outputPath: `/w/out.mp4${evil}`, stages: [{ name: `news${evil}`, status: "ok", durationMs: 12 }] },
    ]);
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelectorAll("article")).toHaveLength(1);
    expect(el.querySelector("h3")?.textContent).toContain("mpr_1<img");
    expect(el.textContent).toContain("news<img src=x");
    expect(el.textContent).toContain("12ms");
    expect(el.textContent).toContain("output: /w/out.mp4<img");
  });

  it("shows the empty state and a dash for missing output", async () => {
    expect((await render([])).textContent).toBe("No media pipeline runs yet.");
    expect((await render([{ id: "mpr_2", status: "running", stages: [] }])).textContent).toContain("output: —");
  });

  it("never assigns HTML to the runs container", () => {
    expect(fnSource).not.toMatch(/innerHTML/);
  });
});
