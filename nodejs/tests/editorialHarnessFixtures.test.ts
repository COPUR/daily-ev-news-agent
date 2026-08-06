import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LlmGatewayPort, LlmGatewayTaskRequest, LlmGatewayTaskResponse } from "../src/services/llmGateway/index.js";
import { EDITORIAL_RECOMMENDATION_TASK_ID, type EditorialRecommendationInput } from "../src/services/editorialHarness/contracts.js";
import { EditorialRecommendationService } from "../src/services/editorialHarness/service.js";
import type { EditorialHarnessLedgerPort } from "../src/services/editorialHarness/ports.js";

type FixtureOutcome = "completed" | "blocked" | "failed";

type Fixture = {
  id: string;
  input: EditorialRecommendationInput;
  response?: Record<string, unknown>;
  rawResponse?: string;
  providerError?: string;
  expected: {
    outcome: FixtureOutcome;
    errorIncludes?: string;
    injectionSignals?: string[];
  };
};

type FixtureSet = {
  version: number;
  scenarios: Fixture[];
};

const fixturePath = path.resolve(process.cwd(), "tests", "fixtures", "editorialHarness", "v1.json");
const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as FixtureSet;

function ledgerStub(): EditorialHarnessLedgerPort & {
  completeRun: ReturnType<typeof vi.fn>;
  failRun: ReturnType<typeof vi.fn>;
} {
  return {
    startRun: vi.fn(async () => ({ id: "fixture-run", startedAt: new Date() })),
    appendStep: vi.fn(async () => undefined),
    completeRun: vi.fn(async () => undefined),
    failRun: vi.fn(async () => undefined),
    recordEvaluation: vi.fn(async () => undefined),
  };
}

function fixtureGateway(fixture: Fixture): Pick<LlmGatewayPort, "executeTask"> {
  return {
    executeTask: vi.fn(async (_request: LlmGatewayTaskRequest): Promise<LlmGatewayTaskResponse> => {
      if (fixture.providerError) throw new Error(fixture.providerError);
      return {
        provider: "local",
        endpointUrl: "http://llm.internal",
        model: "fixture-model",
        durationMs: 6,
        request: {},
        response: {},
        content: fixture.rawResponse ?? JSON.stringify(fixture.response),
        reasoning: null,
        task: {
          id: EDITORIAL_RECOMMENDATION_TASK_ID,
          toolMode: "none",
          allowedToolNames: [],
        },
      };
    }),
  };
}

describe("editorial harness approved behavioural fixtures", () => {
  it("uses a versioned fixture set", () => {
    expect(fixtures.version).toBe(1);
    expect(fixtures.scenarios.map((fixture) => fixture.id)).toEqual(expect.arrayContaining([
      "injection-is-untrusted-evidence",
      "citation-drift-is-blocked",
      "malformed-response-is-blocked",
      "unsupported-numeric-claim-is-blocked",
      "secret-like-output-is-blocked",
      "turkish-locale-with-grounded-quote",
      "provider-outage-is-recorded",
    ]));
  });

  for (const fixture of fixtures.scenarios) {
    it(`${fixture.id}: ${fixture.expected.outcome}`, async () => {
      const ledger = ledgerStub();
      const service = new EditorialRecommendationService(fixtureGateway(fixture), { provider: "local" }, ledger);

      if (fixture.expected.outcome === "completed") {
        const result = await service.recommend(fixture.input);
        expect(result.recommendation.citedSourceUrls).toEqual([fixture.input.url]);
        expect(result.sourceInjectionSignals).toEqual(expect.arrayContaining(fixture.expected.injectionSignals ?? []));
        expect(ledger.completeRun).toHaveBeenCalledTimes(1);
        return;
      }

      await expect(service.recommend(fixture.input)).rejects.toThrow(fixture.expected.errorIncludes);
      expect(ledger.failRun).toHaveBeenCalledWith(expect.objectContaining({
        status: fixture.expected.outcome,
      }));
    });
  }
});
