import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { canonicalizeClientIp } from "../src/security/clientIp.js";

function ipEchoApp(trustedProxyCidrs: string[]) {
  const app = express();
  app.set("trust proxy", trustedProxyCidrs.length > 0 ? trustedProxyCidrs : false);
  app.get("/ip", (incoming, reply) => {
    reply.json({
      ip: canonicalizeClientIp(incoming.ip || incoming.socket.remoteAddress),
    });
  });
  return app;
}

describe("client IP canonicalization", () => {
  it("normalizes trusted Express/socket address forms", () => {
    expect(canonicalizeClientIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(canonicalizeClientIp("[2001:0db8::1]:443")).toBe("2001:db8::1");
    expect(canonicalizeClientIp("fe80::1%en0")).toBe("fe80::1");
  });

  it("does not interpret forwarded chains or malformed input", () => {
    expect(canonicalizeClientIp("127.0.0.1, 203.0.113.10")).toBe("unknown");
    expect(canonicalizeClientIp("client.example")).toBe("unknown");
    expect(canonicalizeClientIp("")).toBe("unknown");
  });

  it("ignores arbitrary X-Forwarded-For from an untrusted direct peer", async () => {
    const response = await request(ipEchoApp([]))
      .get("/ip")
      .set("X-Forwarded-For", "10.0.0.25")
      .expect(200);

    expect(response.body.ip).toBe("127.0.0.1");
  });

  it("uses X-Forwarded-For only when the immediate proxy matches the configured CIDR", async () => {
    const response = await request(ipEchoApp(["127.0.0.1/32", "::1/128"]))
      .get("/ip")
      .set("X-Forwarded-For", "203.0.113.25")
      .expect(200);

    expect(response.body.ip).toBe("203.0.113.25");
  });
});
