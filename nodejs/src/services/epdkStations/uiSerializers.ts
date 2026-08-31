import type { Availability, Socket, Station, StationDTO, StationResultDTO, MobileStationResultDTO } from "./types.js";

const socketTypeUi = {
  AC_TYPE2: { label: "AC Type 2", image: "ac_type2.png" },
  DC_CCS: { label: "DC CCS", image: "dc_ccs.png" },
  DC_CHADEMO: { label: "DC CHAdeMo", image: "dc_chademo.png" },
} as const;
const statusUi = {
  FREE: { label: "free", tone: "success" }, IN_USE: { label: "in_use", tone: "warning" }, RESERVED: { label: "reserved", tone: "info" },
  FAULT: { label: "fault", tone: "danger" }, MAINTENANCE: { label: "maintenance", tone: "warning" }, NON_BUSINESS_HOURS: { label: "non_business_hours", tone: "neutral" },
} as const;

export function serializeAvailability(value: Availability) { return { ...value, ...statusUi[value.status] }; }
export function serializeSocket(value: Socket) { return { ...value, socketType: { code: value.subType, ...socketTypeUi[value.subType] }, availability: value.availability.map(serializeAvailability), powerLabel: `${value.power} kW` }; }
export function safeExternalHttpUrl(value: string): string {
  if (!value.trim()) return "";
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}
export function serializeStation(value: Station) {
  return {
    ...value,
    reservationUrl: safeExternalHttpUrl(value.reservationUrl),
    reportUrl: safeExternalHttpUrl(value.reportUrl),
    coordinates: { latitude: value.lat, longitude: value.lng },
    sockets: value.sockets.map(serializeSocket),
  };
}
function isGreen(value: string): boolean { return ["1", "true", "yes", "evet"].includes(value.trim().toLocaleLowerCase("tr-TR")); }
export function serializeMapStation(value: StationDTO) { return { ...value, coordinates: { latitude: value.lat, longitude: value.lng }, marker: value.available ? (isGreen(value.green) ? "available-green" : "available") : "unavailable" }; }
export function serializeStationResult(value: StationResultDTO | MobileStationResultDTO) { return value; }

export function distanceMeters(origin: { latitude: number; longitude: number }, station: Pick<StationDTO, "lat" | "lng">): number {
  const radians = (value: number) => value * Math.PI / 180;
  const dLat = radians(station.lat - origin.latitude); const dLng = radians(station.lng - origin.longitude);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(origin.latitude)) * Math.cos(radians(station.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export function serializeMapStations(values: StationDTO[], origin?: { latitude: number; longitude: number }) {
  return values.map((value) => ({ ...serializeMapStation(value), distanceMeters: origin ? distanceMeters(origin, value) : null }))
    .sort((left, right) => origin ? (left.distanceMeters ?? 0) - (right.distanceMeters ?? 0) : 0);
}
