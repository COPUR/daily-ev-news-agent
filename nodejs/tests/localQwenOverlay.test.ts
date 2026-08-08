import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(process.cwd(), "..");

function read(relativePath: string): string {
  return readFileSync(path.join(repositoryRoot, relativePath), "utf8");
}

describe("local Sentinel Qwen overlay", () => {
  it("routes analysis, dedup, and localization through the same local model", () => {
    const config = read("k8s/overlays/local-sentinel/sentinel-config-patch.yaml");

    expect(config).toContain("LLM_PROVIDER: ollama");
    expect(config).toContain("OLLAMA_BASE_URL: http://host.docker.internal:11434");
    expect(config).toContain("OLLAMA_MODEL: qwen3.5:latest");
    expect(config).toContain("NEWS_ANALYSIS_AI_ENABLED: \"true\"");
    expect(config).toContain("DEDUP_AI_PROVIDER: ollama");
    expect(config).toContain("DEDUP_AI_MODEL: qwen3.5:latest");
    expect(config).toContain("DEDUP_AI_ENDPOINT_URL: http://host.docker.internal:11434");
    expect(config).toContain('SCRAPER_ADVISOR_ENABLED: "true"');
    expect(config).toContain('SCRAPER_IMPROVEMENT_PROPOSALS_ENABLED: "true"');
  });

  it("allows only the Docker Desktop host gateway Ollama port", () => {
    const policy = read("k8s/overlays/local-sentinel/ollama-host-egress.yaml");
    const kustomization = read("k8s/overlays/local-sentinel/kustomization.yaml");

    expect(policy).toContain("cidr: 192.168.65.254/32");
    expect(policy).toContain("port: 11434");
    expect(policy).not.toContain("0.0.0.0/0");
    expect(kustomization).toContain("ollama-host-egress.yaml");
  });
});
