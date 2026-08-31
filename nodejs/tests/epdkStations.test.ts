import express from "express";
import { createServer as createHttpsServer } from "node:https";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { stationSchema, stationSearchFilterSchema } from "../src/services/epdkStations/contracts.js";
import { createEpdkStationsRouter } from "../src/routes/epdkStations.js";
import { EpdkStationHttpAdapter } from "../src/infrastructure/http/epdkStationHttpAdapter.js";
import { isPublicIpAddress } from "../src/infrastructure/http/epdkNetworkPolicy.js";
import { redactEpdkRequestQuery } from "../src/infrastructure/http/epdkRequestPrivacy.js";
import { serializeStation } from "../src/services/epdkStations/uiSerializers.js";
import type { EpdkStationGateway, Station } from "../src/services/epdkStations/types.js";

const station: Station = {
  id: 42, title: "EPDK Test", address: "Ankara", lat: 39.9334, lng: 32.8597, phone: "444",
  reservationUrl: "", reportUrl: "https://example.test/report", brand: "Test", green: "YES", smart: "NO",
  paymentTypes: [{ name: "CARD" }],
  sockets: [{ id: 7, subType: "DC_CCS", power: 180, prices: [{ price: 9.5, startTime: "2026-08-27T00:00:00Z", endTime: "2026-08-28T00:00:00Z" }], availability: [{ status: "FREE", startTime: "2026-08-27T00:00:00Z", endTime: "2026-08-28T00:00:00Z" }] }],
};

function fakeGateway(): EpdkStationGateway {
  return {
    listStations: vi.fn().mockResolvedValue([
      { id: 2, lat: 41.01, lng: 29.01, available: false, green: "NO", title: "Far", brand: "B" },
      { id: 1, lat: 41, lng: 29, available: true, green: "YES", title: "Near", brand: "A" },
    ]),
    getStation: vi.fn().mockResolvedValue(station), searchStations: vi.fn().mockResolvedValue([{ id: 42, title: "EPDK Test", address: "Ankara", brand: null }]),
    searchMobileStations: vi.fn().mockResolvedValue([{ id: 42, title: "EPDK Test", brand: "Test", phone: "444", cities: ["Ankara"] }]),
    getMinMaxPrice: vi.fn().mockResolvedValue({ minPrice: 7.5, maxPrice: 12 }), listBrands: vi.fn().mockResolvedValue([{ brandId: "b1", brandName: "Brand" }]),
    listCities: vi.fn().mockResolvedValue([{ id: "c1", name: "Ankara", cityCode: 6 }]), listDistricts: vi.fn().mockResolvedValue([{ id: "d1", name: "Çankaya" }]),
  };
}
function app(gateway = fakeGateway()) { const value = express(); value.use("/epdk", createEpdkStationsRouter(gateway)); return value; }

describe("EPDK station integration", () => {
  it("parses the exact station, socket, tariff and availability contract", () => {
    expect(stationSchema.parse({ ...station, reservationUrl: null })).toMatchObject({ id: 42, reservationUrl: "", sockets: [{ subType: "DC_CCS", availability: [{ status: "FREE" }] }] });
    expect(() => stationSchema.parse({ ...station, sockets: [{ ...station.sockets[0], subType: "TESLA_NACS" }] })).toThrow();
    expect(() => stationSchema.parse({ ...station, title: "x".repeat(501) })).toThrow();
  });

  it("blocks executable or credential-bearing URLs from UI serializers", () => {
    expect(serializeStation({ ...station, reservationUrl: "javascript:alert(1)", reportUrl: "https://user:secret@example.test/report" })).toMatchObject({
      reservationUrl: "",
      reportUrl: "",
    });
    expect(serializeStation(station).reportUrl).toBe("https://example.test/report");
  });

  it("redacts EPDK location and filter query values from logs", () => {
    expect(redactEpdkRequestQuery("/api/epdk/stations", { latitude: "41", longitude: "29", page: "1" })).toEqual({
      latitude: "[REDACTED]",
      longitude: "[REDACTED]",
      page: "1",
    });
    expect(redactEpdkRequestQuery("/health", { latitude: "41" })).toEqual({ latitude: "41" });
  });

  it("classifies DNS answers before production EPDK sockets are opened", () => {
    expect(isPublicIpAddress("8.8.8.8")).toBe(true);
    expect(isPublicIpAddress("10.0.0.5")).toBe(false);
    expect(isPublicIpAddress("127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("::1")).toBe(false);
    expect(isPublicIpAddress("fd00::1")).toBe(false);
  });

  it("accepts only the exact search-filter field set", () => {
    expect(stationSearchFilterSchema.parse({ socketTypes: ["AC_TYPE2"], coordinatesAndDistance: { latitude: 41, longitude: 29, distance: 25000 } })).toBeTruthy();
    expect(() => stationSearchFilterSchema.parse({ shell: "rm -rf" })).toThrow();
  });

  it("serializes map stations and sorts them by client coordinates", async () => {
    const response = await request(app()).get("/epdk/stations?latitude=41&longitude=29").expect(200);
    expect(response.body.items.map((item: { id: number }) => item.id)).toEqual([1, 2]);
    expect(response.body.items[0]).toMatchObject({ marker: "available-green", coordinates: { latitude: 41, longitude: 29 }, distanceMeters: 0 });
  });

  it("serializes socket UI metadata on station detail", async () => {
    const response = await request(app()).get("/epdk/stations/id/42?at=2026-08-27T10:00:00Z").expect(200);
    expect(response.body.sockets[0]).toMatchObject({ powerLabel: "180 kW", socketType: { code: "DC_CCS", label: "DC CCS" }, availability: [{ label: "free", tone: "success" }] });
  });

  it("passes decoded filters to the application port", async () => {
    const gateway = fakeGateway(); const filter = { text: "Ankara", available: true, socketTypes: ["DC_CCS"] };
    await request(app(gateway)).get(`/epdk/stations/search?filter=${encodeURIComponent(JSON.stringify(filter))}`).expect(200);
    expect(gateway.searchStations).toHaveBeenCalledWith(filter);
  });

  it("returns a deterministic validation response for malformed filter JSON", async () => {
    const gateway = fakeGateway();
    for (const path of ["/epdk/stations/search", "/epdk/stationsmobile/search"]) {
      const response = await request(app(gateway)).get(path).query({ filter: "{" }).expect(422);
      expect(response.body).toMatchObject({
        detail: "EPDK contract validation failed",
        code: "epdk_contract_invalid",
        issues: [{ path: ["filter"], message: "Invalid filter JSON" }],
      });
    }
    expect(gateway.searchStations).not.toHaveBeenCalled();
    expect(gateway.searchMobileStations).not.toHaveBeenCalled();
  });

  it("rejects non-official or insecure upstream URLs", () => {
    expect(() => new EpdkStationHttpAdapter("http://sarjtr.epdk.gov.tr/sarjet/api", 1000)).toThrow(/official HTTPS/);
    expect(() => new EpdkStationHttpAdapter("https://evil.example/sarjet/api", 1000)).toThrow(/official HTTPS/);
    expect(() => new EpdkStationHttpAdapter("http://localhost:9090/sarjet/api", 1000, 1000, { allowLocalhost: true })).not.toThrow();
    expect(() => new EpdkStationHttpAdapter("http://192.168.1.10:9090/sarjet/api", 1000, 1000, { allowLocalhost: true })).toThrow(/loopback/);
    expect(() => new EpdkStationHttpAdapter("https://sarjtr.epdk.gov.tr/sarjet/api", 1000, 1000, { testCaCertificate: "dummy" })).toThrow(/test CA certificate/);
    expect(() => new EpdkStationHttpAdapter("http://localhost:9090/sarjet/api", 1000, 1000, { allowLocalhost: true, testCaCertificate: "dummy" })).toThrow(/HTTPS loopback/);
    expect(() => new EpdkStationHttpAdapter("https://localhost:9443/sarjet/api", 1000, 1000, { allowLocalhost: true, testCaCertificate: "dummy" })).not.toThrow();
    expect(() => new EpdkStationHttpAdapter("https://sarjtr.epdk.gov.tr/other", 1000)).toThrow(/official HTTPS/);
    expect(() => new EpdkStationHttpAdapter("http://localhost:9090/other", 1000, 1000, { allowLocalhost: true })).toThrow(/loopback/);
    expect(() => new EpdkStationHttpAdapter("https://sarjtr.epdk.gov.tr/sarjet/api", 0)).toThrow(/timeout/);
    expect(() => new EpdkStationHttpAdapter("https://localhost:9443/sarjet/api", 1000, 1000, { allowLocalhost: true, testCaCertificate: Buffer.alloc(65_537) })).toThrow(/64 KiB/);
    const adapter = new EpdkStationHttpAdapter("https://sarjtr.epdk.gov.tr/sarjet/api", 1000);
    expect(() => adapter.getMinMaxPrice("../secrets")).toThrow(/path segment/);
  });

  it("calls an HTTPS loopback EPDK mock with a verified disposable dummy certificate", async () => {
    let received = "";
    const certificateDir = mkdtempSync(join(tmpdir(), "epdk-dummy-cert-"));
    const keyPath = join(certificateDir, "localhost.key.pem");
    const certificatePath = join(certificateDir, "localhost.cert.pem");
    const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyPath, "-out", certificatePath], { encoding: "utf8" });
    if (generated.status !== 0) throw new Error(`Unable to generate dummy EPDK test certificate: ${generated.stderr}`);
    const certificate = readFileSync(certificatePath);
    const server = createHttpsServer({ key: readFileSync(keyPath), cert: certificate }, (incoming, outgoing) => {
      received = incoming.url ?? "";
      if (received.endsWith("/brands")) {
        outgoing.setHeader("content-type", "text/html");
        outgoing.end("<html>not JSON</html>");
        return;
      }
      outgoing.setHeader("content-type", "application/json");
      if (received.includes("/stations/id/42/")) {
        outgoing.end(JSON.stringify(station));
        return;
      }
      if (received.includes("/stations/getMinMaxPrice/")) {
        outgoing.end(JSON.stringify({ minPrice: 7.5, maxPrice: 12 }));
        return;
      }
      outgoing.end(JSON.stringify([{ id: 42, title: "EPDK Test", address: "Ankara", brand: null }]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address(); if (!address || typeof address === "string") throw new Error("mock server address unavailable");
      const adapter = new EpdkStationHttpAdapter(`https://127.0.0.1:${address.port}/sarjet/api`, 1000, 1000, { allowLocalhost: true, testCaCertificate: certificate });
      await expect(adapter.searchStations({ text: "Ankara", available: true })).resolves.toHaveLength(1);
      const encodedFilter = received.slice(received.lastIndexOf("/") + 1);
      expect(received).toContain("/sarjet/api/stations/search/");
      expect(JSON.parse(decodeURIComponent(encodedFilter))).toEqual({ text: "Ankara", available: true });
      const istanbulPriceFilter = { cities: ["city-34"] };
      await expect(adapter.getMinMaxPrice(encodeURIComponent(JSON.stringify(istanbulPriceFilter)))).resolves.toEqual({ minPrice: 7.5, maxPrice: 12 });
      const encodedPriceFilter = received.slice(received.lastIndexOf("/") + 1);
      expect(received).toContain("/sarjet/api/stations/getMinMaxPrice/");
      expect(JSON.parse(decodeURIComponent(encodedPriceFilter))).toEqual(istanbulPriceFilter);
      await expect(adapter.getStation(42, new Date("2026-08-27T10:00:00Z"))).resolves.toMatchObject({ id: 42 });
      expect(received).toContain("/stations/id/42/2026-08-27%2013%3A00%3A00");
      await expect(adapter.listBrands()).rejects.toThrow(/non-JSON content type/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      rmSync(certificateDir, { recursive: true, force: true });
    }
  });
});
