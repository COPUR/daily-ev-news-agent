import { describe, expect, it } from "vitest";
import {
  isEditorialMcpLoopbackUrl,
  isEditorialMcpTrustedProxyPeer,
  normalizeEditorialMcpNetworkBoundary,
  normalizeEditorialMcpPublicUrl,
  requireEditorialMcpSingleTenant,
} from "../src/editorialMcp/httpConfigPolicy.js";

describe("editorial MCP public URL policy", () => {
  it("accepts canonical public HTTPS and explicit loopback development URLs", () => {
    expect(normalizeEditorialMcpPublicUrl("https://mcp.example.test:443/mcp").toString())
      .toBe("https://mcp.example.test/mcp");
    const local = normalizeEditorialMcpPublicUrl("http://127.0.0.1:3001/mcp");
    expect(isEditorialMcpLoopbackUrl(local)).toBe(true);
  });

  it.each([
    "https://user:secret@mcp.example.test/mcp",
    "http://mcp.example.test/mcp",
    "https://mcp.example.test:8443/mcp",
    "https://mcp.example.test/mcp?credential=value",
    "https://mcp.example.test/other",
  ])("rejects unsafe public metadata URL %s", (value) => {
    expect(() => normalizeEditorialMcpPublicUrl(value)).toThrow();
  });

  it("requires the bind address to match a loopback public URL exactly", () => {
    const publicUrl = normalizeEditorialMcpPublicUrl("http://127.0.0.1:3001/mcp");
    expect(normalizeEditorialMcpNetworkBoundary({ host: "127.0.0.1", publicUrl }))
      .toEqual({ host: "127.0.0.1", trustedProxyAddresses: [] });
    expect(() => normalizeEditorialMcpNetworkBoundary({ host: "0.0.0.0", publicUrl }))
      .toThrow("same exact loopback");
    expect(() => normalizeEditorialMcpNetworkBoundary({ host: "::", publicUrl }))
      .toThrow("same exact loopback");
    expect(() => normalizeEditorialMcpNetworkBoundary({ host: "::1", publicUrl }))
      .toThrow("same exact loopback");
  });

  it("requires and enforces exact direct-peer addresses for a public reverse proxy boundary", () => {
    const publicUrl = normalizeEditorialMcpPublicUrl("https://mcp.example.test/mcp");
    expect(() => normalizeEditorialMcpNetworkBoundary({ host: "0.0.0.0", publicUrl }))
      .toThrow("trusted HTTPS reverse-proxy CIDRs");
    expect(() => normalizeEditorialMcpNetworkBoundary({
      host: "0.0.0.0",
      publicUrl,
      trustedProxyCidrsCsv: "10.42.0.0/16",
    })).toThrow("exact /32 or /128");

    const boundary = normalizeEditorialMcpNetworkBoundary({
      host: "0.0.0.0",
      publicUrl,
      trustedProxyCidrsCsv: "10.42.7.19/32,fd00::19/128",
    });
    expect(isEditorialMcpTrustedProxyPeer("::ffff:10.42.7.19", boundary.trustedProxyAddresses)).toBe(true);
    expect(isEditorialMcpTrustedProxyPeer("10.42.7.20", boundary.trustedProxyAddresses)).toBe(false);
  });

  it("fails closed because editorial approval storage is not tenant-keyed", () => {
    expect(requireEditorialMcpSingleTenant("single-tenant")).toBe("single-tenant");
    expect(() => requireEditorialMcpSingleTenant("pooled")).toThrow("pooled tenancy is not supported");
    expect(() => requireEditorialMcpSingleTenant("")).toThrow("single-tenant is required");
  });
});
