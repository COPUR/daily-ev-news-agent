import axios from "axios";
import { EpdkStationHttpAdapter } from "../infrastructure/http/epdkStationHttpAdapter.js";
import { env } from "../config/env.js";

const SAMPLE_STATION_LIMIT = 5;

async function main() {
  const adapter = new EpdkStationHttpAdapter(
    env.EPDK_STATION_API_BASE_URL,
    env.EPDK_STATION_API_TIMEOUT_MS,
    env.EPDK_STATION_METADATA_CACHE_TTL_MS,
  );

  console.log("Fetching cities to find Istanbul ID...");
  const cities = await adapter.listCities();
  const istanbul = cities.find((city) => city.cityCode === 34)
    ?? cities.find((city) => city.name.localeCompare("İstanbul", "tr", { sensitivity: "base" }) === 0);

  if (!istanbul) {
    throw new Error("Istanbul not found in cities list.");
  }
  console.log(`Found Istanbul city ID: ${istanbul.id}`);

  const filter = { cities: [istanbul.id] };

  console.log("Firing pricing request (getMinMaxPrice) for all CPOs in Istanbul to EPDK server...");
  const pricing = await adapter.getMinMaxPrice(encodeURIComponent(JSON.stringify(filter)));
  console.log("Network Price Boundary for Istanbul:");
  console.log(JSON.stringify(pricing, null, 2));

  console.log("\nFetching stations in Istanbul to sample CPO detailed pricing...");
  const stations = await adapter.searchStations(filter);
  console.log(`Found ${stations.length} stations in Istanbul.`);

  if (stations.length > 0) {
    const sampleSize = Math.min(SAMPLE_STATION_LIMIT, stations.length);
    console.log(`\nFetching detailed pricing for a sample of ${sampleSize} stations...`);

    for (let i = 0; i < sampleSize; i++) {
      const station = stations[i];
      try {
        const detail = await adapter.getStation(station.id, new Date());
        const prices = detail.sockets.flatMap((socket) => socket.prices.map((price) => price.price));
        console.log(`- Station: ${detail.title} (Brand: ${detail.brand})`);
        if (prices.length > 0) {
          console.log(`  Prices: ${[...new Set(prices)].join(", ")} TL/kWh`);
        } else {
          console.log("  Prices: Not available");
        }
      } catch {
        console.log(`- Station ${station.id}: Failed to fetch details`);
      }
    }
  }
}

main().catch((error) => {
  if (axios.isAxiosError(error)) {
    if (error.response?.status === 403) {
      console.error("EPDK returned HTTP 403 after the TLS connection reached its edge. Use an EPDK-authorized source network; do not import APK signing material or bypass TLS.");
    } else {
      const status = error.response?.status == null ? "unavailable" : String(error.response.status);
      console.error(`EPDK pricing request failed (HTTP status: ${status}, network code: ${error.code ?? "unavailable"}).`);
    }
  } else {
    console.error(`Failed to fetch Istanbul EPDK prices: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  process.exitCode = 1;
});
