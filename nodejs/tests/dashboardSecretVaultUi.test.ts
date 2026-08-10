import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const html = fs.readFileSync(path.resolve("public/dashboard/index.html"), "utf8");
const app = fs.readFileSync(path.resolve("public/dashboard/app.js"), "utf8");
const css = fs.readFileSync(path.resolve("public/dashboard/style.css"), "utf8");

describe("dashboard credential vault", () => {
  it("presents secrets as an accessible, structured security form", () => {
    expect(html).toContain('class="security-hero"');
    expect(html).toContain('id="secretKeyInput"');
    expect(html).toContain('id="secretValueInput" type="password"');
    expect(html).toContain('aria-describedby="secretValueHelp"');
    expect(html).toContain('id="secretValueHelp"');
    expect(html).toContain('for="secretValueInput"');
    expect(html).toContain('id="internalAuthPasskeyBtn"');
    expect(html).toContain('data-secret-visibility="secretValueInput"');
    expect(html).toContain('id="secretActionStatus"');
    expect(html).toContain('id="secretConfiguredCount"');
  });

  it("renders only masked credential inventory and requires confirmation before clear", () => {
    expect(app).toContain("function renderSecretsVault");
    expect(app).toContain("maskedPreview");
    expect(app).toContain("window.confirm(`Clear ${key} from encrypted runtime storage?`)");
    expect(app).toContain('[data-secret-visibility]');
    expect(app).toContain('const protectedSecretFields = ["secretKeyInput", "secretValueInput"]');
    expect(app).toContain("function syncSecretValuePolicy");
    expect(app).toContain('valueInput.setAttribute("aria-invalid", String(hasValue && !validation.valid))');
    expect(app).not.toMatch(/localStorage\.setItem\([^\n]*(?:secret|token|password)/i);
  });

  it("has responsive vault-specific styling", () => {
    expect(css).toContain(".security-console");
    expect(css).toContain(".secret-inventory-grid");
    expect(css).toContain(".secret-input-shell");
    expect(css).toContain(".secret-input-shell.is-invalid");
    expect(css).toContain(".secret-input-shell.is-valid");
    expect(css).toMatch(/@media \(max-width: 780px\)[\s\S]*\.security-console/);
  });
});
