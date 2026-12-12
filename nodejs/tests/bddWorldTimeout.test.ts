import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_BDD_REQUEST_TIMEOUT_MS,
  DEFAULT_BDD_SCENARIO_TIMEOUT_MS,
  DEFAULT_BDD_STEP_TIMEOUT_MS,
  fetchWithBddTimeout,
  remainingScenarioMs,
  resolveBddTimeouts,
} from "./acceptance/support/timeouts.js";

describe("BDD acceptance world timeouts", () => {
  let hangingServer: http.Server;
  let hangingBaseUrl = "";
  const openSockets = new Set<import("node:net").Socket>();

  beforeAll(async () => {
    hangingServer = http.createServer((_req, _res) => {
      // Intentionally leave request open to simulate a stalled backend.
    });
    hangingServer.on("connection", (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = hangingServer.address() as AddressInfo;
    hangingBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    for (const socket of openSockets) socket.destroy();
    await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
  });

  it("clamps step, scenario, and request timeouts from env safely", () => {
    expect(DEFAULT_BDD_STEP_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000);
    expect(DEFAULT_BDD_SCENARIO_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
    expect(DEFAULT_BDD_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(resolveBddTimeouts({})).toEqual({
      stepTimeoutMs: DEFAULT_BDD_STEP_TIMEOUT_MS,
      scenarioTimeoutMs: DEFAULT_BDD_SCENARIO_TIMEOUT_MS,
      requestTimeoutMs: DEFAULT_BDD_REQUEST_TIMEOUT_MS,
    });
    expect(
      resolveBddTimeouts({
        DEN_BDD_STEP_TIMEOUT_MS: "5000",
        DEN_BDD_SCENARIO_TIMEOUT_MS: "12000",
        DEN_BDD_REQUEST_TIMEOUT_MS: "1500",
      }),
    ).toEqual({
      stepTimeoutMs: 5_000,
      scenarioTimeoutMs: 12_000,
      requestTimeoutMs: 1_500,
    });
    expect(
      resolveBddTimeouts({
        DEN_BDD_STEP_TIMEOUT_MS: "50",
        DEN_BDD_SCENARIO_TIMEOUT_MS: "9999999",
        DEN_BDD_REQUEST_TIMEOUT_MS: "invalid",
      }),
    ).toEqual({
      stepTimeoutMs: 1_000,
      scenarioTimeoutMs: 600_000,
      requestTimeoutMs: DEFAULT_BDD_REQUEST_TIMEOUT_MS,
    });
  });

  it("aborts hung HTTP requests within the bounded timeout", async () => {
    const started = Date.now();
    await expect(
      fetchWithBddTimeout(
        `${hangingBaseUrl}/api/health`,
        { method: "GET" },
        { requestTimeoutMs: 200 },
      ),
    ).rejects.toThrow(/timed out|abort/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rejects immediately when the scenario deadline has already expired", async () => {
    const deadlineMs = Date.now() - 10;
    expect(() => remainingScenarioMs(deadlineMs)).toThrow(/scenario timeout exceeded/i);
    await expect(
      fetchWithBddTimeout(
        `${hangingBaseUrl}/api/health`,
        { method: "GET" },
        { requestTimeoutMs: 5_000, scenarioDeadlineMs: deadlineMs },
      ),
    ).rejects.toThrow(/scenario timeout exceeded/i);
  });
});
