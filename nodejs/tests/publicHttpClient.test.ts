import { describe, expect, it } from "vitest";
import { createPinnedLookup, isPrivateNetworkAddress, resolvePublicHttpUrl } from "../src/infrastructure/http/publicHttpClient.js";

describe("public HTTP policy", () => {
  it.each(["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1", "::1", "fd00::1"])(
    "classifies %s as private",
    (address) => expect(isPrivateNetworkAddress(address)).toBe(true),
  );

  it("rejects private DNS answers and URL credentials", async () => {
    const privateLookup = (async () => [{ address: "169.254.169.254", family: 4 }]) as any;
    await expect(resolvePublicHttpUrl("https://metadata.example/latest", privateLookup)).rejects.toThrow(/private/i);
    await expect(resolvePublicHttpUrl("https://user:pass@example.com/path", privateLookup)).rejects.toThrow(/credentials/i);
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
});
