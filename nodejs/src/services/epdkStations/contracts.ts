import { z } from "zod";
import { SOCKET_STATUSES, SOCKET_TYPES } from "./types.js";

const finite = z.number().finite();
const boundedText = (max: number) => z.string().max(max);
const identifier = boundedText(128).min(1);
const dateTime = boundedText(64).min(1).refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date-time");
export const coordinatesAndDistanceSchema = z.object({ latitude: finite.min(-90).max(90), longitude: finite.min(-180).max(180), distance: z.number().int().min(0).max(1_000_000) });
export const priceRangeSchema = z.object({ minPrice: finite.nonnegative().max(1_000_000), maxPrice: finite.nonnegative().max(1_000_000) }).refine((value) => value.minPrice <= value.maxPrice, "minPrice must not exceed maxPrice");
export const timedPriceSchema = z.object({ price: finite.nonnegative().max(1_000_000), startTime: dateTime, endTime: dateTime });
export const availabilitySchema = z.object({ status: z.enum(SOCKET_STATUSES), startTime: dateTime, endTime: dateTime });
export const paymentOptionSchema = z.object({ name: boundedText(160) });
export const socketSchema = z.object({
  id: z.number().int(), subType: z.enum(SOCKET_TYPES), power: finite.nonnegative().max(10_000),
  prices: z.array(timedPriceSchema).max(1_000), availability: z.array(availabilitySchema).max(1_000),
});
export const stationSchema = z.object({
  id: z.number().int(), title: boundedText(500), address: boundedText(2_000), lat: finite.min(-90).max(90), lng: finite.min(-180).max(180),
  phone: boundedText(80), reservationUrl: boundedText(2_048).nullable().transform((value) => value ?? ""), reportUrl: boundedText(2_048),
  sockets: z.array(socketSchema).max(200), paymentTypes: z.array(paymentOptionSchema).max(100), brand: boundedText(300).nullable(),
  green: boundedText(32), smart: boundedText(32),
});
export const stationDtoSchema = z.object({
  id: z.number().int(), lat: finite.min(-90).max(90), lng: finite.min(-180).max(180), available: z.boolean(), green: boundedText(32),
  title: boundedText(500).nullable().transform((value) => value ?? ""), brand: boundedText(300).nullable().transform((value) => value ?? ""),
});
export const stationResultDtoSchema = z.object({ id: z.number().int(), title: boundedText(500), address: boundedText(2_000), brand: boundedText(300).nullable() });
export const mobileStationResultDtoSchema = z.object({ id: z.number().int(), title: boundedText(500), brand: boundedText(300), phone: boundedText(80), cities: z.array(boundedText(100)).max(81) });
export const brandSchema = z.object({ brandId: identifier, brandName: boundedText(300) });
export const networkOperatorSchema = z.object({ operatorid: identifier, operatortitle: boundedText(300) });
export const citySchema = z.object({ id: identifier, name: boundedText(100), cityCode: z.number().int().min(1).max(999) });
export const districtSchema = z.object({ id: identifier, name: boundedText(160) });

export const stationSearchFilterSchema = z.object({
  text: z.string().trim().max(160).optional(), socketTypes: z.array(z.enum(SOCKET_TYPES)).max(3).optional(), available: z.boolean().optional(),
  compatibleStations: z.boolean().optional(), networkOperators: z.array(z.string().max(100)).max(100).optional(), networkOperatorBrands: z.array(z.string().max(100)).max(100).optional(),
  cities: z.array(z.string().max(100)).max(81).optional(), districts: z.array(z.string().max(100)).max(1000).optional(), green: z.boolean().optional(),
  coordinatesAndDistance: coordinatesAndDistanceSchema.optional(), priceRange: priceRangeSchema.optional(),
}).strict();
export const mobileStationSearchFilterSchema = z.object({ cities: z.array(z.string().max(100)).max(81).optional() }).strict();
