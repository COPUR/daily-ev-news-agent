# EPDK station API security analysis

Status: security controls and deterministic fixtures verified locally through
2026-08-31. A live request reached the production HTTP edge but was denied with
`403 Forbidden`; this status does not claim authorized upstream access.

## Scope and trust boundaries

The `epdkStations` application port is read-only. Its HTTP adapter calls the official
Şarj@TR base URL, `https://sarjtr.epdk.gov.tr/sarjet/api`, and the Express router
publishes normalized JSON below `/epdk` and `/api/epdk`. EPDK responses, station
links, filters, client coordinates, DNS answers, and all values recovered from the
mobile application are untrusted input.

This integration does not copy the mobile application's root/jailbreak behavior
or impersonate the application. Inspection of the supplied archive found no
reusable TLS client certificate and private key. APK signing records such as
`META-INF/*.RSA` and `META-INF/*.SF` establish package provenance; they are not
TLS client credentials and cannot be used for mTLS. The outbound adapter sends no
EPDK API key, access token, refresh token, client certificate, or client private
key.

Production server authentication uses Node's configured/default public CA trust
set. The application composition root reads the dummy CA option only when
`NODE_ENV=test`, and the adapter additionally restricts any supplied test CA to an
HTTPS loopback host. That CA is a server trust anchor for a separately provisioned
mock; it is not a client identity and is never applied to the official host.

## Implemented local topology

The application publishes a normalized facade through its ordinary HTTP listener,
which defaults to `http://localhost:8000`. The station routes are available as
both `http://localhost:8000/epdk/...` and
`http://localhost:8000/api/epdk/...`. They are not a transparent copy of the
upstream `/sarjet/api` namespace.

There is no repository-managed HTTPS listener or reverse proxy at
`https://localhost:9443/sarjet/api`. Tests prove that the outbound adapter can act
as a client of an independently started HTTPS loopback mock and can validate that
mock with a disposable CA. The adapter does not create the mock, bind port 9443,
or forward localhost traffic to production.

## Threats and implemented controls

| Threat | Impact | Implemented control |
| --- | --- | --- |
| SSRF through a configurable base URL | Access to internal services or cloud metadata | Exact scheme, hostname, port, and `/sarjet/api` path allowlist; credentials, query, and fragment are rejected. Production DNS answers are checked in the socket lookup and private, loopback, link-local, benchmark, multicast, and documentation ranges are denied. |
| DNS rebinding | An allowlisted hostname resolves to a private target | Public-IP enforcement runs in the TLS agent's lookup callback, not only as a preflight check. Certificate hostname verification remains enabled. |
| TLS downgrade or MITM | Station data manipulation or disclosure | HTTPS is mandatory in production, TLS 1.2 is the minimum, `rejectUnauthorized=true`, environment proxies are disabled, and production never receives the test CA. There is no insecure fallback. |
| Redirect to another origin | Allowlist escape or credential leakage | Axios redirects are disabled (`maxRedirects=0`). |
| Path traversal / request splitting | Calling an unintended upstream route | Generated paths must start with one slash, have no backslash, CR/LF, or double slash, and are limited to 16,000 bytes. Dynamic segments reject decoded path delimiters. Search objects use strict schemas before percent encoding. |
| Mutation of the regulatory API | Integrity or legal risk | The gateway and Postman collection contain GET operations only. A Postman pre-request policy aborts if the method or fixed production base URL changes. |
| Malformed, oversized, or hostile upstream content | Memory exhaustion, parser failure, UI injection | Requests have a 1–30 second timeout, four-socket ceiling, 10 MB response limit, strict JSON content-type check, fail-closed JSON parsing, bounded Zod strings/lists/numbers, and enum/range validation. Contract failures return a generic gateway error. |
| Executable station links | `javascript:` / `data:` execution or credential-bearing links in a UI | UI serialization retains only HTTP(S) URLs without embedded credentials; all other links become an empty string. JSON is returned as data and must still be rendered as text by the frontend. |
| Precise-location leakage | Exposure of a user's coordinates and search preferences | `latitude`, `longitude`, `filter`, and station-detail time are redacted from verbose EPDK request logs. Local EPDK responses receive `Cache-Control: no-store`. |
| Unbounded production fan-out | Upstream overload and local resource exhaustion | The TLS agent permits four sockets per integration instance. Static brands, cities, districts, and price bounds use a TTL cache capped at 512 keys. Response collection counts are capped. |
| Secret or certificate leakage in tooling | Credential compromise | The collection uses `noauth`, disables its cookie jar and redirects, stores no keys, client certificate, or CA, and enforces strict SSL. The regression guard scans for TLS bypasses and unexpected methods. |

## Authorization and privacy notes

The local routes run after the application's configured OAuth 2.0/DPoP middleware.
When that global middleware is disabled, the EPDK routes have no separate local
authentication layer. The upstream calls themselves are credential-free GET
requests; WAF or network admission is not modeled as an application access-token
flow.
An installation that bypasses those paths or exposes the service publicly must add
an ingress rate limit and an explicit allowed browser-origin policy. CORS is not an
authorization mechanism. Exact station coordinates are functional response data;
operators must restrict log, Postman-console, and collection-run export retention.

EPDK may return `403` because of WAF, geographic/network, throttling, or formal
access policy. Receiving an HTTP response means DNS, TCP, and TLS completed far
enough to reach EPDK's HTTP edge; it is not evidence of a missing or rejected APK
certificate. Do not work around that decision with copied mobile headers, a TLS
bypass, or an unapproved certificate. Obtain production access from EPDK and use
an authorized source network.

## Residual risk and verification

- Contract fields were recovered from a compiled client and can change upstream.
  Bounded parsing fails closed; contract changes require fixture and serializer review.
- The adapter does not pin a leaf/public key, so it relies on the public CA ecosystem.
  Pinning is intentionally omitted because there is no EPDK-published rotation policy.
- Live availability can become stale between fetch and display. It must never be used
  as an authorization or billing authority.
- The `getMinMaxPrice` suffix is retained for client compatibility but is not exposed
  as an arbitrary local route parameter.

Run the focused checks from `nodejs/`:

```sh
npm run epdk:security:guardrails
npx vitest run tests/epdkStations.test.ts
npm run build
```

An optional, non-deterministic live diagnostic resolves Istanbul and samples its
price bounds and station tariffs:

```sh
npm run epdk:istanbul:pricing
```

This command is not part of CI. Outside an EPDK-authorized source network it is
expected to stop safely on `403` without printing the upstream HTML body. It must
not be used with TLS bypasses, APK signing material, or impersonation headers.

The Postman artifact and operational notes are in `postman/`.
