export const SOCKET_TYPES = ["DC_CHADEMO", "DC_CCS", "AC_TYPE2"] as const;
export type SocketType = (typeof SOCKET_TYPES)[number];

export const SOCKET_STATUSES = ["FREE", "IN_USE", "RESERVED", "FAULT", "MAINTENANCE", "NON_BUSINESS_HOURS"] as const;
export type SocketStatus = (typeof SOCKET_STATUSES)[number];

export interface CoordinatesAndDistance { latitude: number; longitude: number; distance: number }
export interface PriceRange { minPrice: number; maxPrice: number }
export interface TimedPrice { price: number; startTime: string; endTime: string }
export interface Availability { status: SocketStatus; startTime: string; endTime: string }
export interface PaymentOption { name: string }
export interface Socket { id: number; subType: SocketType; power: number; prices: TimedPrice[]; availability: Availability[] }
export interface Station {
  id: number; title: string; address: string; lat: number; lng: number; phone: string;
  reservationUrl: string; reportUrl: string; sockets: Socket[]; paymentTypes: PaymentOption[];
  brand: string | null; green: string; smart: string;
}
export interface StationDTO { id: number; lat: number; lng: number; available: boolean; green: string; title: string; brand: string }
export interface StationResultDTO { id: number; title: string; address: string; brand: string | null }
export interface MobileStationResultDTO { id: number; title: string; brand: string; phone: string; cities: string[] }
export interface NetworkOperator { operatorid: string; operatortitle: string }
export interface NetworkOperatorBrand { brandId: string; brandName: string }
export interface City { id: string; name: string; cityCode: number }
export interface District { id: string; name: string }

export interface StationSearchFilter {
  text?: string;
  socketTypes?: SocketType[];
  available?: boolean;
  compatibleStations?: boolean;
  networkOperators?: string[];
  networkOperatorBrands?: string[];
  cities?: string[];
  districts?: string[];
  green?: boolean;
  coordinatesAndDistance?: CoordinatesAndDistance;
  priceRange?: PriceRange;
}

export interface MobileStationSearchFilter { cities?: string[] }

export interface EpdkStationGateway {
  listStations(): Promise<StationDTO[]>;
  getStation(id: number, at: Date): Promise<Station>;
  searchStations(filter: StationSearchFilter): Promise<StationResultDTO[]>;
  searchMobileStations(filter: MobileStationSearchFilter): Promise<MobileStationResultDTO[]>;
  getMinMaxPrice(suffix?: string): Promise<PriceRange>;
  listBrands(): Promise<NetworkOperatorBrand[]>;
  listCities(): Promise<City[]>;
  listDistricts(cityId: string): Promise<District[]>;
}
