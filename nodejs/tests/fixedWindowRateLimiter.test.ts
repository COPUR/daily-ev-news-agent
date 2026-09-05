import { describe, expect, it } from "vitest";
import { FixedWindowRateLimiter } from "../src/security/fixedWindowRateLimiter.js";

describe("fixed window security limiter", () => {
  it("rejects unsafe capacity and timing configuration", () => {
    expect(() => new FixedWindowRateLimiter(0, 60_000, 120_000)).toThrow(/positive finite/i);
    expect(() => new FixedWindowRateLimiter(1, 60_000, 120_000, 0)).toThrow(/positive finite/i);
  });

  it("blocks excess attempts and releases the key after the block window", () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new FixedWindowRateLimiter(2, 60_000, 120_000, 10, () => nowMs);

    expect(limiter.consume("client-a").allowed).toBe(true);
    expect(limiter.consume("client-a").allowed).toBe(true);
    expect(limiter.consume("client-a")).toEqual({ allowed: false, retryAfterSeconds: 120 });

    nowMs += 120_001;
    expect(limiter.consume("client-a").allowed).toBe(true);
  });

  it("starts a fresh allowance window when a shorter block expires", () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new FixedWindowRateLimiter(1, 60_000, 10_000, 10, () => nowMs);

    expect(limiter.consume("client-a").allowed).toBe(true);
    expect(limiter.consume("client-a").allowed).toBe(false);
    nowMs += 10_001;
    expect(limiter.consume("client-a").allowed).toBe(true);
  });

  it("never evicts an active block to admit a high-cardinality key", () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new FixedWindowRateLimiter(1, 60_000, 120_000, 2, () => nowMs);

    expect(limiter.consume("blocked").allowed).toBe(true);
    expect(limiter.consume("blocked").allowed).toBe(false);
    expect(limiter.consume("idle").allowed).toBe(true);
    expect(limiter.consume("new").allowed).toBe(true);
    expect(limiter.consume("blocked").allowed).toBe(false);

    const allBlocked = new FixedWindowRateLimiter(1, 60_000, 120_000, 2, () => nowMs);
    for (const key of ["a", "b"]) {
      expect(allBlocked.consume(key).allowed).toBe(true);
      expect(allBlocked.consume(key).allowed).toBe(false);
    }
    expect(allBlocked.consume("c").allowed).toBe(false);
  });
});
