# EPDK production Postman collection

Import `EPDK_Production_Read_Only.postman_collection.json` into Postman to call the public read paths of the official Şarj@TR production API directly. This collection does not call the local Node facade or a localhost reverse proxy.

## Safety boundary

- `baseUrl` is fixed to `https://sarjtr.epdk.gov.tr/sarjet/api` and a collection-level pre-request guard rejects any changed base URL.
- Every request is `GET`; the guard rejects mutation methods.
- The collection uses normal platform TLS validation. It contains no credential, client certificate, dummy CA, `verify=false` equivalent, or certificate bypass. No reusable TLS client credential was found in the supplied APK; APK signing metadata is not a client certificate. Do not disable Postman's **SSL certificate verification** setting.
- Collection-level protocol policy enforces strict SSL, disables redirects and the cookie jar, and keeps the insecure HTTP parser off.
- Responses must be JSON and no larger than 10 MiB. Contract smoke tests check the expected response shape.

## Variables and order of use

1. **Stations / List station map DTOs** stores the first returned station ID in `stationId`; override it if you want a specific station. **Get station detail** generates the required Istanbul-time `yyyy-MM-dd HH:mm:ss` value immediately before the request.
2. **Reference data / List cities** stores the first returned city ID in `cityId`; override it before **List districts by city** if you want another city.
3. Edit `searchFilter` to use the full station search. Supported properties are `text`, `socketTypes`, `available`, `compatibleStations`, `networkOperators`, `networkOperatorBrands`, `cities`, `districts`, `green`, `coordinatesAndDistance`, and `priceRange`. The script validates the top-level keys and percent-encodes the JSON as one path segment.
4. Edit `mobileSearchFilter` for the lightweight mobile search; its only supported property is `cities`.
5. Leave `minMaxPriceSuffixJson` empty to call `/stations/getMinMaxPrice/`. If the deployed upstream requires a filter suffix, set it to a JSON object; the script percent-encodes it as one path segment.

Socket type values observed in the client contract are `DC_CHADEMO`, `DC_CCS`, and `AC_TYPE2`.

## Production access behavior

The EPDK edge may return `403 Forbidden` because of WAF, geographic/network policy, throttling, or a production access policy. Receiving that HTTP response means the request reached EPDK's HTTP edge after TLS negotiation; it is not a client-certificate validation error. That upstream decision is not a reason to add mobile-app impersonation headers, import APK signing material, or bypass TLS. Confirm access requirements with EPDK and use an authorized source network if the request is denied. The collection intentionally reports non-2xx responses as failed tests while preserving the response for diagnosis.

Avoid publishing response bodies that contain exact station coordinates or operational details beyond their intended use. Postman console and collection-run exports can persist these responses locally.
