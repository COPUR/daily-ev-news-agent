import { Router, type Response } from "express";
import { ZodError, z } from "zod";
import { env } from "../config/env.js";
import { EpdkStationHttpAdapter } from "../infrastructure/http/epdkStationHttpAdapter.js";
import { mobileStationSearchFilterSchema, stationSearchFilterSchema } from "../services/epdkStations/contracts.js";
import type { EpdkStationGateway } from "../services/epdkStations/types.js";
import { serializeMapStations, serializeStation, serializeStationResult } from "../services/epdkStations/uiSerializers.js";

const idSchema = z.coerce.number().int().positive();
const coordinateSchema = z.coerce.number().finite();
function failure(reply: Response, error: unknown) {
  if (error instanceof ZodError) return reply.status(422).json({ detail: "EPDK contract validation failed", code: "epdk_contract_invalid", issues: error.issues });
  return reply.status(502).json({ detail: "EPDK upstream request failed", code: "epdk_upstream_failed" });
}
function decodeFilter(raw: unknown): unknown {
  if (raw == null || raw === "") return {};
  if (typeof raw !== "string" || raw.length > 12_000) throw new ZodError([{ code: "custom", path: ["filter"], message: "Invalid filter" }]);
  try {
    return JSON.parse(raw);
  } catch {
    throw new ZodError([{ code: "custom", path: ["filter"], message: "Invalid filter JSON" }]);
  }
}

function testCaCertificate(): Buffer | undefined {
  if (env.NODE_ENV !== "test" || !env.EPDK_STATION_TEST_CA_CERT_BASE64) return undefined;
  const certificate = Buffer.from(env.EPDK_STATION_TEST_CA_CERT_BASE64, "base64");
  if (!certificate.toString("utf8").includes("-----BEGIN CERTIFICATE-----")) throw new Error("EPDK_STATION_TEST_CA_CERT_BASE64 must contain a PEM certificate");
  return certificate;
}

export function createEpdkStationsRouter(gateway: EpdkStationGateway = new EpdkStationHttpAdapter(env.EPDK_STATION_API_BASE_URL, env.EPDK_STATION_API_TIMEOUT_MS, env.EPDK_STATION_METADATA_CACHE_TTL_MS, {
  allowLocalhost: env.NODE_ENV === "test",
  testCaCertificate: testCaCertificate(),
})) {
  const router = Router();
  router.get("/stations", async (request, reply) => { try {
    const lat = request.query.latitude == null ? undefined : coordinateSchema.min(-90).max(90).parse(request.query.latitude);
    const lng = request.query.longitude == null ? undefined : coordinateSchema.min(-180).max(180).parse(request.query.longitude);
    const items = serializeMapStations(await gateway.listStations(), lat == null || lng == null ? undefined : { latitude: lat, longitude: lng });
    reply.json({ items, total: items.length });
  } catch (error) { failure(reply, error); } });
  router.get("/stations/id/:stationId", async (request, reply) => { try {
    const at = request.query.at ? new Date(String(request.query.at)) : new Date(); if (Number.isNaN(at.getTime())) throw new ZodError([{ code: "custom", path: ["at"], message: "Invalid date" }]);
    reply.json(serializeStation(await gateway.getStation(idSchema.parse(request.params.stationId), at)));
  } catch (error) { failure(reply, error); } });
  router.get("/stations/search", async (request, reply) => { try { const items = (await gateway.searchStations(stationSearchFilterSchema.parse(decodeFilter(request.query.filter)))).map(serializeStationResult); reply.json({ items, total: items.length }); } catch (error) { failure(reply, error); } });
  router.get("/stationsmobile/search", async (request, reply) => { try { const items = (await gateway.searchMobileStations(mobileStationSearchFilterSchema.parse(decodeFilter(request.query.filter)))).map(serializeStationResult); reply.json({ items, total: items.length }); } catch (error) { failure(reply, error); } });
  router.get("/stations/getMinMaxPrice", async (_request, reply) => { try { reply.json(await gateway.getMinMaxPrice()); } catch (error) { failure(reply, error); } });
  router.get("/brands", async (_request, reply) => { try { reply.json({ items: await gateway.listBrands() }); } catch (error) { failure(reply, error); } });
  router.get("/cities/list", async (_request, reply) => { try { reply.json({ items: await gateway.listCities() }); } catch (error) { failure(reply, error); } });
  router.get("/districts/list/id/:cityId", async (request, reply) => { try { const cityId = z.string().min(1).max(100).parse(request.params.cityId); reply.json({ items: await gateway.listDistricts(cityId) }); } catch (error) { failure(reply, error); } });
  return router;
}
