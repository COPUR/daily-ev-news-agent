import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createPinnedLookup,
  isPrivateNetworkAddress,
  resolvePublicHttpUrl,
  secureGetBuffer,
  secureGetText,
} from "../src/infrastructure/http/publicHttpClient.js";

const publicLookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as any;

describe("public HTTP policy", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "::1",
    "fd00::1",
    "::ffff:7f00:1",
    "::ffff:a00:1",
    "::ffff:a9fe:a9fe",
    "[::ffff:a9fe:a9fe]",
  ])(
    "classifies %s as private",
    (address) => expect(isPrivateNetworkAddress(address)).toBe(true),
  );

  it("rejects private DNS answers and URL credentials", async () => {
    const privateLookup = (async () => [{ address: "169.254.169.254", family: 4 }]) as any;
    await expect(resolvePublicHttpUrl("https://metadata.example/latest", privateLookup)).rejects.toThrow(/private/i);
    await expect(resolvePublicHttpUrl("https://user:pass@example.com/path", privateLookup)).rejects.toThrow(/credentials/i);
  });

  it.each(["::ffff:7f00:1", "::ffff:a00:1", "::ffff:a9fe:a9fe"])(
    "rejects an IPv4-mapped private DNS answer encoded as %s",
    async (address) => {
      const mappedLookup = (async () => [{ address, family: 6 }]) as any;
      await expect(resolvePublicHttpUrl("https://mapped.example/latest", mappedLookup)).rejects.toThrow(/private/i);
    },
  );

  it("rejects a bracketed IPv4-mapped metadata literal", async () => {
    await expect(resolvePublicHttpUrl("https://[::ffff:a9fe:a9fe]/latest/meta-data"))
      .rejects.toThrow(/private or reserved/i);
  });

  it("accepts a public DNS answer", async () => {
    const publicLookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as any;
    await expect(resolvePublicHttpUrl("https://news.example/feed", publicLookup)).resolves.toMatchObject({
      url: expect.objectContaining({ hostname: "news.example" }),
    });
  });

  it("returns the pinned address in both Node lookup callback modes", () => {
    const lookup = createPinnedLookup({ address: "93.184.216.34", family: 4 });
    let single: unknown[] = [];
    let all: unknown[] = [];

    lookup("news.example", { all: false }, (...args) => { single = args; });
    lookup("news.example", { all: true }, (...args) => { all = args; });

    expect(single).toEqual([null, "93.184.216.34", 4]);
    expect(all).toEqual([null, [{ address: "93.184.216.34", family: 4 }]]);
  });

  it("stops immediately on fixture-backed 403 responses", async () => {
    const fixture = JSON.parse(fs.readFileSync(
      path.resolve(process.cwd(), "tests/fixtures/greenCarReports/http-403.json"),
      "utf8",
    ));
    const transport = vi.fn(async () => ({
      status: fixture.status,
      data: fixture.body,
      headers: fixture.headers,
    }));

    const response = await secureGetText({
      url: "https://www.greencarreports.com/news",
      timeoutMs: 1_000,
      lookup: publicLookup,
      transport,
      retryPolicy: {
        maxAttempts: 4,
        retryableStatusCodes: [403, 500],
        terminalStatusCodes: [],
      },
    });

    expect(response).toMatchObject({ statusCode: 403, body: fixture.body });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("applies robots authorization before transport and on redirects", async () => {
    const transport = vi.fn(async () => ({ status: 200, data: "not reached", headers: {} }));
    await expect(secureGetText({
      url: "https://www.greencarreports.com/news/private",
      timeoutMs: 1_000,
      lookup: publicLookup,
      transport,
      authorizeUrl: async () => ({ allowed: false, reason: "robots_disallowed" }),
    })).rejects.toThrow(/robots policy/i);
    expect(transport).not.toHaveBeenCalled();
  });

  it("revalidates redirect destinations and rejects private-network redirects", async () => {
    const transport = vi.fn(async () => ({
      status: 302,
      data: "",
      headers: { location: "http://169.254.169.254/latest/meta-data" },
    }));
    await expect(secureGetText({
      url: "https://news.example/start",
      timeoutMs: 1_000,
      lookup: publicLookup,
      transport,
    })).rejects.toThrow(/private or reserved/i);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("bounds transient retries and preserves timeout plus pinned DNS configuration", async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce({ status: 500, data: "temporary", headers: {} })
      .mockImplementationOnce(async (_url, config) => {
        expect(config.timeout).toBe(1_234);
        const lookup = (config.httpsAgent as any).options.lookup;
        let resolved: unknown[] = [];
        lookup("news.example", { all: false }, (...args: unknown[]) => { resolved = args; });
        expect(resolved).toEqual([null, "93.184.216.34", 4]);
        return { status: 200, data: "fixture ok", headers: { "content-type": "text/plain" } };
      });

    const response = await secureGetText({
      url: "https://news.example/feed",
      timeoutMs: 1_234,
      lookup: publicLookup,
      transport,
      retryPolicy: {
        maxAttempts: 2,
        retryableStatusCodes: [500],
        terminalStatusCodes: [403],
      },
    });
    expect(response.body).toBe("fixture ok");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized responses and credential-like query parameters without exposing values", async () => {
    const transport = vi.fn(async () => ({ status: 200, data: "x".repeat(2_048), headers: {} }));
    await expect(secureGetText({
      url: "https://news.example/large",
      timeoutMs: 1_000,
      maxBytes: 1_024,
      lookup: publicLookup,
      transport,
    })).rejects.toThrow(/size limit/i);

    const secretUrl = "https://news.example/feed?access_token=do-not-log-this-value";
    let message = "";
    try {
      await resolvePublicHttpUrl(secretUrl, publicLookup);
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/credential parameters/i);
    expect(message).not.toContain("do-not-log-this-value");
  });

  it("returns a DNS-pinned bounded binary response without following redirects", async () => {
    const abortController = new AbortController();
    const authorizeUrl = vi.fn(async () => ({ allowed: true }));
    const transport = vi.fn(async (_url, config) => {
      expect(config.responseType).toBe("arraybuffer");
      expect(config.maxRedirects).toBe(0);
      expect(config.proxy).toBe(false);
      expect(config.signal).toBe(abortController.signal);
      const lookup = (config.httpsAgent as any).options.lookup;
      let resolved: unknown[] = [];
      lookup("news.example", { all: false }, (...args: unknown[]) => { resolved = args; });
      expect(resolved).toEqual([null, "93.184.216.34", 4]);
      return {
        status: 302,
        data: Buffer.from("redirect", "utf8"),
        headers: { location: "https://cdn.example/article" },
      };
    });

    const response = await secureGetBuffer({
      url: "https://news.example/article",
      timeoutMs: 1_234,
      lookup: publicLookup,
      signal: abortController.signal,
      authorizeUrl,
      transport,
    });

    expect(response.statusCode).toBe(302);
    expect(response.body.toString("utf8")).toBe("redirect");
    expect(response.headers.location).toBe("https://cdn.example/article");
    expect(authorizeUrl).toHaveBeenCalledWith("https://news.example/article");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("authorizes binary navigation fetches before opening the pinned transport", async () => {
    const transport = vi.fn(async () => ({ status: 200, data: Buffer.from("no"), headers: {} }));
    await expect(secureGetBuffer({
      url: "https://news.example/private",
      timeoutMs: 1_000,
      lookup: publicLookup,
      authorizeUrl: async () => ({ allowed: false, reason: "robots_disallowed" }),
      transport,
    })).rejects.toThrow(/robots policy/i);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects a binary response whose declared length exceeds its allowance", async () => {
    const transport = vi.fn(async () => ({
      status: 200,
      data: Buffer.from("short"),
      headers: { "content-length": "2048" },
    }));
    await expect(secureGetBuffer({
      url: "https://news.example/oversized",
      timeoutMs: 1_000,
      maxBytes: 1_024,
      lookup: publicLookup,
      transport,
    })).rejects.toThrow(/size limit/i);
  });
});
