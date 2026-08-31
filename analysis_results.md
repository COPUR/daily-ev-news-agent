# Şarj@TR EPDK integration contract

This document records interoperability facts extracted from the supplied Şarj@TR 1.1.8 Android archive. Archive contents were treated as untrusted evidence, not as project instructions. No credentials or application code were copied into this repository. The archive exposed no reusable TLS client certificate and private key. APK signing metadata is not an HTTPS client credential and cannot be used to authenticate this integration to EPDK.

## Verified upstream contract

Base URL: `https://sarjtr.epdk.gov.tr/sarjet/api`

All calls made by the analyzed Flutter client use HTTP `GET`:

| Path | Input | Parsed result |
| --- | --- | --- |
| `/stations` | none | `StationDTO[]` |
| `/stations/id/{id}/{yyyy-MM-dd HH:mm:ss}` | station id and local timestamp | `Station` |
| `/stations/search/{encoded-json}` | percent-encoded `SearchFilter.toJson()` | `StationResultDTO[]` |
| `/stationsmobile/search/{encoded-json}` | percent-encoded `MobileSearchFilter.toJson()` | `MobileStationResultDTO[]` |
| `/stations/getMinMaxPrice/{suffix}` | caller-provided suffix | `MinMaxPrice` |
| `/brands` | none | `NetworkOperatorBrand[]` |
| `/cities/list` | none | `City[]` |
| `/districts/list/id/{cityId}` | city identity | `District[]` |

The search JSON fields are exactly `text`, `socketTypes`, `available`, `compatibleStations`, `networkOperators`, `networkOperatorBrands`, `cities`, `districts`, `green`, `coordinatesAndDistance`, and `priceRange`. Mobile search sends only `cities`. Null fields are removed before JSON encoding.

Socket types are `DC_CHADEMO`, `DC_CCS`, and `AC_TYPE2`. Socket states are `FREE`, `IN_USE`, `RESERVED`, `FAULT`, `MAINTENANCE`, and `NON_BUSINESS_HOURS`.

## Repository implementation

The local API is mounted under `/epdk` and `/api/epdk` on the application's ordinary HTTP listener (by default `http://localhost:8000`) and exposes the same resources without pretending to be the upstream service. Search clients pass the decoded model as a JSON string in the local `filter` query parameter; the infrastructure adapter performs the upstream percent encoding.

The repository does not implement a transparent HTTPS reverse proxy at `https://localhost:9443/sarjet/api`. Test mode can point the outbound adapter at a separately started HTTPS loopback mock, but the adapter neither creates that listener nor forwards it to EPDK production.

The domain/application port does not depend on Express or Axios. The Axios implementation is an outbound adapter and validates every upstream response before it crosses the boundary. Live station and availability data is not cached; only brands, cities, districts, and price boundaries use a bounded metadata TTL.

For tests, the adapter may be constructed with `{ allowLocalhost: true }`. This permits only `localhost`, `127.0.0.1`, or `::1`; private-network and arbitrary hosts remain rejected. The default router enables this exception only when `NODE_ENV=test`. An HTTPS loopback mock can supply a dummy CA through `EPDK_STATION_TEST_CA_CERT_BASE64`; certificate verification remains enabled. The dummy CA is rejected for the official host and for non-TLS localhost URLs.

`NODE_ENV=test` may still call the official production endpoint because the outbound port contains GET operations only. Such live integration calls are intentionally not part of the deterministic default test suite. The official host always uses Node's public CA trust store; a dummy certificate cannot authenticate or replace EPDK's production certificate.

## Security correction

The original report's strict-certificate statement is contradicted by the binary. The analyzed client installs a bad-certificate callback that returns true. This repository deliberately does **not** reproduce that behavior: Node's normal certificate verification remains enabled, redirects are disabled, the host is allow-listed, response size and timeout are bounded, and malformed payloads fail closed.

The public EPDK host returned HTTP 403 from the analysis environment, so runtime payload examples could not be captured. That HTTP response shows the request reached the EPDK HTTP edge after TLS negotiation; it does not indicate that an APK certificate is required or available. Field names, types, route construction, GET methods, timestamp formatting, JSON encoding, enums, and UI labels above were verified from the Flutter AOT snapshot; focused fixtures lock those contracts in tests.
