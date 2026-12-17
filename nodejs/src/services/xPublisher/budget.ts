import type { XBudgetLedgerPort } from "./ports.js";
import type {
  XBudgetSnapshot,
  XPublisherBudgetConfig,
  XPublisherCostOperation,
  XSpendLedgerEntry,
} from "./types.js";

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class XBudgetCircuitBreakerError extends Error {
  constructor(
    public readonly scope: "test_cap" | "total_cap",
    public readonly currentSpendUsd: number,
    public readonly attemptedCostUsd: number,
    public readonly capUsd: number,
  ) {
    super(
      `X publisher ${scope} circuit breaker tripped: current=${currentSpendUsd.toFixed(4)} USD + attempted=${attemptedCostUsd.toFixed(4)} USD > cap=${capUsd.toFixed(2)} USD`,
    );
    this.name = "XBudgetCircuitBreakerError";
  }
}

export class InMemoryXBudgetLedger implements XBudgetLedgerPort {
  private readonly entries: XSpendLedgerEntry[] = [];

  async getCumulativeSpendUsd(scope: "test" | "total"): Promise<number> {
    if (scope === "test") {
      return roundUsd(
        this.entries
          .filter((e) => e.scope === "test")
          .reduce((acc, e) => acc + e.costUsd, 0),
      );
    }
    return roundUsd(this.entries.reduce((acc, e) => acc + e.costUsd, 0));
  }

  async recordSpend(entry: XSpendLedgerEntry): Promise<void> {
    this.entries.push({ ...entry });
  }
}

export class XBudgetCircuitBreaker {
  constructor(
    private readonly ledger: XBudgetLedgerPort,
    private readonly config: XPublisherBudgetConfig,
  ) {}

  costForOperation(operation: XPublisherCostOperation): number {
    const p = this.config.pricesUsd;
    switch (operation) {
      case "media_init":
        return p.mediaInit;
      case "media_append":
        return p.mediaAppend;
      case "media_finalize":
        return p.mediaFinalize;
      case "media_status":
        return p.mediaStatus;
      case "post_create":
        return p.postCreate;
      case "post_with_url":
        return p.postWithUrl;
      case "user_read":
        return p.userRead;
      case "own_post_read":
        return p.ownPostRead;
    }
  }

  estimatePackageCostUsd(args: { chunkCount: number; hasPoll: boolean }): number {
    const p = this.config.pricesUsd;
    return roundUsd(
      p.mediaInit
        + args.chunkCount * p.mediaAppend
        + p.mediaFinalize
        + p.mediaStatus
        + p.postCreate
        + p.postWithUrl
        + (args.hasPoll ? p.postCreate : 0),
    );
  }

  async assertCanSpend(scope: "test" | "total", additionalUsd: number): Promise<void> {
    if (!this.config.enabled) return;
    const totalSpent = await this.ledger.getCumulativeSpendUsd("total");
    if (roundUsd(totalSpent + additionalUsd) > this.config.totalCapUsd) {
      throw new XBudgetCircuitBreakerError(
        "total_cap",
        totalSpent,
        additionalUsd,
        this.config.totalCapUsd,
      );
    }
    if (scope === "test") {
      const testSpent = await this.ledger.getCumulativeSpendUsd("test");
      if (roundUsd(testSpent + additionalUsd) > this.config.testCapUsd) {
        throw new XBudgetCircuitBreakerError(
          "test_cap",
          testSpent,
          additionalUsd,
          this.config.testCapUsd,
        );
      }
    }
  }

  async recordSuccess(
    operation: XPublisherCostOperation,
    status: number,
    scope: "test" | "total" = "test",
  ): Promise<number> {
    const costUsd = status < 400 ? this.costForOperation(operation) : 0;
    if (costUsd > 0) {
      await this.ledger.recordSpend({
        scope,
        operation,
        costUsd,
        status,
        recordedAt: new Date().toISOString(),
      });
    }
    return costUsd;
  }

  async snapshot(): Promise<XBudgetSnapshot> {
    return {
      testSpentUsd: await this.ledger.getCumulativeSpendUsd("test"),
      totalSpentUsd: await this.ledger.getCumulativeSpendUsd("total"),
      testCapUsd: this.config.testCapUsd,
      totalCapUsd: this.config.totalCapUsd,
    };
  }
}
