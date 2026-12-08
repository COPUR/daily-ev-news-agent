import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import {
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWK,
} from "jose";

type JsonObject = Record<string, unknown>;

const REALM = String(process.env.KEYCLOAK_TEST_REALM || "daily-ev").trim();
const PERMANENT_CLIENT_ID = "daily-ev-spa";
const API_AUDIENCE = "daily-ev-api";
const REQUIRED_SCOPE = "news:read";
const REQUIRED_PROTOCOL_SCOPE = "basic";
const PRIVILEGED_SCOPES = new Set([
  "news:write",
  "sources:manage",
  "cpo:manage",
  "pipeline:operate",
  "catalog:manage",
  "scheduler:manage",
  "system:operations",
  "system:config",
  "system:secrets",
  "realm-management",
]);

function requiredEnvironment(name: string): string {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function keycloakBaseUrl(): string {
  const parsed = new URL(requiredEnvironment("KEYCLOAK_BASE_URL"));
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error("KEYCLOAK_BASE_URL must be an origin without credentials, path, query, or fragment");
  }
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(hostname)) {
    throw new Error("The integration verifier only connects to an HTTP loopback Keycloak origin");
  }
  return parsed.origin;
}

function assertCondition(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

async function readJson(response: Response): Promise<JsonObject> {
  const text = await response.text();
  if (text.length > 1_000_000) throw new Error("Keycloak response exceeded the integration-test limit");
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  assertCondition(parsed && typeof parsed === "object" && !Array.isArray(parsed), "Expected a JSON object response");
  return parsed as JsonObject;
}

async function keycloakRequest(
  url: string,
  init: RequestInit,
  acceptedStatuses: readonly number[],
): Promise<{ response: Response; body: JsonObject }> {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const body = await readJson(response);
  if (!acceptedStatuses.includes(response.status)) {
    const rawError = typeof body.error === "string"
      ? body.error
      : typeof body.errorMessage === "string"
        ? body.errorMessage
        : "unexpected_response";
    const errorCode = rawError.replace(/[^A-Za-z0-9 ._:-]/g, "_").slice(0, 160);
    throw new Error(`Keycloak request failed with ${response.status} (${errorCode})`);
  }
  return { response, body };
}

async function waitForRealm(issuer: string): Promise<void> {
  const deadline = Date.now() + 300_000;
  const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(discoveryUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
      lastStatus = response.status;
      if (response.ok) {
        const body = await readJson(response);
        assertCondition(body.issuer === issuer, "Keycloak discovery issuer did not match the requested loopback issuer");
        return;
      }
    } catch {
      // The pinned container and its database are still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Keycloak realm did not become ready (last status ${lastStatus || "unreachable"})`);
}

async function adminAccessToken(baseUrl: string): Promise<string> {
  const form = new URLSearchParams({
    grant_type: "password",
    client_id: "admin-cli",
    username: requiredEnvironment("KEYCLOAK_ADMIN_USERNAME"),
    password: requiredEnvironment("KEYCLOAK_ADMIN_PASSWORD"),
  });
  const { body } = await keycloakRequest(
    `${baseUrl}/realms/master/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    },
    [200],
  );
  assertCondition(typeof body.access_token === "string" && body.access_token.length > 100, "Admin access token was not issued");
  return body.access_token;
}

async function adminRequest(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  acceptedStatuses: readonly number[] = [200],
) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return keycloakRequest(`${baseUrl}${path}`, { ...init, headers }, acceptedStatuses);
}

async function locateClient(baseUrl: string, adminToken: string, clientId: string): Promise<JsonObject> {
  const { response } = await fetchWithAdminArray(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/clients?clientId=${encodeURIComponent(clientId)}&max=2`,
  );
  assertCondition(response.length === 1, `Expected exactly one ${clientId} client`);
  return response[0];
}

async function fetchWithAdminArray(
  baseUrl: string,
  token: string,
  path: string,
): Promise<{ response: JsonObject[] }> {
  const result = await fetch(`${baseUrl}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await result.text();
  assertCondition(result.ok, `Keycloak admin request failed with ${result.status}`);
  assertCondition(text.length <= 1_000_000, "Keycloak admin response exceeded the integration-test limit");
  const body = JSON.parse(text) as unknown;
  assertCondition(Array.isArray(body), "Expected a JSON array from Keycloak admin API");
  return { response: body as JsonObject[] };
}

function representationId(representation: JsonObject, label: string): string {
  assertCondition(typeof representation.id === "string" && representation.id.length > 0, `${label} did not have an id`);
  return representation.id;
}

async function attachedScopeNames(
  baseUrl: string,
  adminToken: string,
  clientUuid: string,
  kind: "default" | "optional",
): Promise<string[]> {
  const { response } = await fetchWithAdminArray(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/clients/${encodeURIComponent(clientUuid)}/${kind}-client-scopes`,
  );
  return response.map((scope) => String(scope.name || "")).filter(Boolean);
}

async function assertPermanentClientContract(baseUrl: string, adminToken: string): Promise<void> {
  const client = await locateClient(baseUrl, adminToken, PERMANENT_CLIENT_ID);
  const clientUuid = representationId(client, "Permanent SPA client");
  const attributes = (client.attributes && typeof client.attributes === "object" ? client.attributes : {}) as JsonObject;
  assertCondition(client.publicClient === true, "Permanent SPA client must remain public");
  assertCondition(client.standardFlowEnabled === true, "Permanent SPA client must retain authorization-code flow");
  assertCondition(client.directAccessGrantsEnabled === false, "Permanent SPA client must not enable direct grants");
  assertCondition(client.implicitFlowEnabled === false, "Permanent SPA client must not enable implicit flow");
  assertCondition(client.serviceAccountsEnabled === false, "Permanent SPA client must not enable service accounts");
  assertCondition(client.fullScopeAllowed === false, "Permanent SPA client must not inherit every realm role");
  assertCondition(attributes["pkce.code.challenge.method"] === "S256", "Permanent SPA client must require PKCE S256");
  assertCondition(attributes["dpop.bound.access.tokens"] === "true", "Permanent SPA client must require DPoP-bound tokens");

  const attachedScopes = [
    ...await attachedScopeNames(baseUrl, adminToken, clientUuid, "default"),
    ...await attachedScopeNames(baseUrl, adminToken, clientUuid, "optional"),
  ];
  assertCondition(attachedScopes.includes(REQUIRED_SCOPE), "Permanent SPA client is missing news:read");
  assertCondition(attachedScopes.includes(REQUIRED_PROTOCOL_SCOPE), "Permanent SPA client is missing Keycloak's basic subject mapper scope");
  const privileged = attachedScopes.filter((scope) => PRIVILEGED_SCOPES.has(scope));
  assertCondition(privileged.length === 0, `Permanent SPA client has privileged scopes: ${privileged.join(", ")}`);
}

function idFromLocation(location: string | null, label: string): string {
  assertCondition(location, `${label} creation did not return a Location header`);
  const id = location.split("/").filter(Boolean).at(-1) || "";
  assertCondition(/^[A-Za-z0-9_-]{8,128}$/.test(id), `${label} Location header contained an invalid id`);
  return id;
}

async function createEphemeralClient(baseUrl: string, adminToken: string, clientId: string): Promise<string> {
  const { response } = await adminRequest(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/clients`,
    {
      method: "POST",
      body: JSON.stringify({
        clientId,
        name: "Ephemeral DPoP integration contract client",
        enabled: true,
        publicClient: true,
        bearerOnly: false,
        protocol: "openid-connect",
        standardFlowEnabled: false,
        directAccessGrantsEnabled: true,
        implicitFlowEnabled: false,
        serviceAccountsEnabled: false,
        fullScopeAllowed: false,
        attributes: {
          "dpop.bound.access.tokens": "true",
        },
        protocolMappers: [{
          name: "audience",
          protocol: "openid-connect",
          protocolMapper: "oidc-audience-mapper",
          consentRequired: false,
          config: {
            "included.client.audience": API_AUDIENCE,
            "id.token.claim": "false",
            "access.token.claim": "true",
          },
        }],
      }),
    },
    [201],
  );
  return idFromLocation(response.headers.get("location"), "Ephemeral client");
}

async function attachLeastPrivilegeScopes(baseUrl: string, adminToken: string, clientUuid: string): Promise<void> {
  const current = await fetchWithAdminArray(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/clients/${encodeURIComponent(clientUuid)}/default-client-scopes`,
  );
  for (const scope of current.response) {
    const scopeId = representationId(scope, "Default client scope");
    await adminRequest(
      baseUrl,
      adminToken,
      `/admin/realms/${encodeURIComponent(REALM)}/clients/${encodeURIComponent(clientUuid)}/default-client-scopes/${encodeURIComponent(scopeId)}`,
      { method: "DELETE" },
      [204],
    );
  }

  const allScopes = await fetchWithAdminArray(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/client-scopes`,
  );
  for (const requiredScopeName of [REQUIRED_PROTOCOL_SCOPE, REQUIRED_SCOPE]) {
    const requiredScope = allScopes.response.filter((scope) => scope.name === requiredScopeName);
    assertCondition(requiredScope.length === 1, `Realm must expose exactly one ${requiredScopeName} client scope`);
    const scopeId = representationId(requiredScope[0], `${requiredScopeName} client scope`);
    await adminRequest(
      baseUrl,
      adminToken,
      `/admin/realms/${encodeURIComponent(REALM)}/clients/${encodeURIComponent(clientUuid)}/default-client-scopes/${encodeURIComponent(scopeId)}`,
      { method: "PUT" },
      [204],
    );
  }

  const attached = await attachedScopeNames(baseUrl, adminToken, clientUuid, "default");
  assertCondition(
    attached.length === 2 && [REQUIRED_PROTOCOL_SCOPE, REQUIRED_SCOPE].every((scope) => attached.includes(scope)),
    "Ephemeral client must have only basic and news:read as default scopes",
  );
}

async function createEphemeralUser(
  baseUrl: string,
  adminToken: string,
  username: string,
  password: string,
): Promise<string> {
  const { response } = await adminRequest(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/users`,
    {
      method: "POST",
      body: JSON.stringify({
        username,
        email: username,
        firstName: "DPoP",
        lastName: "Contract",
        enabled: true,
        emailVerified: true,
        credentials: [{ type: "password", value: password, temporary: false }],
      }),
    },
    [201],
  );
  return idFromLocation(response.headers.get("location"), "Ephemeral user");
}

async function createDpopProof(args: {
  url: string;
  method: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
  accessToken?: string;
  nonce?: string;
}): Promise<string> {
  const payload: JsonObject = {
    jti: crypto.randomUUID(),
    htm: args.method.toUpperCase(),
    htu: args.url,
  };
  if (args.accessToken) {
    payload.ath = crypto.createHash("sha256").update(args.accessToken).digest("base64url");
  }
  if (args.nonce) payload.nonce = args.nonce;
  return new SignJWT(payload)
    .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: args.publicJwk })
    .setIssuedAt()
    .sign(args.privateKey);
}

async function obtainDpopToken(args: {
  issuer: string;
  clientId: string;
  username: string;
  password: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}): Promise<JsonObject> {
  const tokenEndpoint = `${args.issuer}/protocol/openid-connect/token`;
  const form = new URLSearchParams({
    grant_type: "password",
    client_id: args.clientId,
    username: args.username,
    password: args.password,
    scope: `openid ${REQUIRED_SCOPE}`,
  });

  let nonce = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const proof = await createDpopProof({
      url: tokenEndpoint,
      method: "POST",
      privateKey: args.privateKey,
      publicJwk: args.publicJwk,
      nonce: nonce || undefined,
    });
    const response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        DPoP: proof,
      },
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const body = await readJson(response);
    if (response.ok) return body;
    nonce = String(response.headers.get("dpop-nonce") || "").trim();
    if (!nonce || attempt === 1) {
      const errorCode = typeof body.error === "string" ? body.error.slice(0, 80) : "token_rejected";
      throw new Error(`Keycloak DPoP token request failed with ${response.status} (${errorCode})`);
    }
  }
  throw new Error("Keycloak DPoP token request did not complete");
}

function assertDpopToken(tokenResponse: JsonObject, expectedJkt: string, clientId: string, issuer: string): string {
  assertCondition(String(tokenResponse.token_type || "").toLowerCase() === "dpop", "Token response token_type was not DPoP");
  assertCondition(typeof tokenResponse.access_token === "string", "Token response did not contain an access token");
  const accessToken = tokenResponse.access_token;
  const payload = decodeJwt(accessToken) as JsonObject;
  const cnf = (payload.cnf && typeof payload.cnf === "object" ? payload.cnf : {}) as JsonObject;
  assertCondition(cnf.jkt === expectedJkt, "Access-token cnf.jkt did not match the client public-key thumbprint");
  assertCondition(payload.iss === issuer, "Access-token issuer did not match the imported realm");
  assertCondition(payload.azp === clientId || payload.client_id === clientId, "Access token was not attributed to the ephemeral client");
  const audiences = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud || "")];
  assertCondition(audiences.includes(API_AUDIENCE), "Access token did not contain the API audience");
  const scopes = String(payload.scope || "").split(/\s+/).filter(Boolean);
  assertCondition(scopes.includes(REQUIRED_SCOPE), "Access token did not contain news:read");
  assertCondition(scopes.every((scope) => !PRIVILEGED_SCOPES.has(scope)), "Access token unexpectedly contained a privileged application scope");
  return accessToken;
}

async function listen(app: ReturnType<typeof express>): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function assertProjectMiddlewareAccepts(args: {
  issuer: string;
  accessToken: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
  expectedClientId: string;
}): Promise<void> {
  const app = express();
  const server = await listen(app);
  const port = (server.address() as AddressInfo).port;
  const resourceOrigin = `http://127.0.0.1:${port}`;
  const resourceUrl = `${resourceOrigin}/articles/page`;

  process.env.SKIP_DOTENV_LOAD = "true";
  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = process.env.DPOP_TEST_LOG_LEVEL === "warn" ? "warn" : "silent";
  process.env.OAUTH2_DPOP_ENABLED = "true";
  process.env.OAUTH2_PUBLIC_ORIGIN = resourceOrigin;
  process.env.OAUTH2_ISSUER_URL = args.issuer;
  process.env.OAUTH2_AUDIENCE = API_AUDIENCE;
  process.env.OAUTH2_REQUIRED_SCOPES_CSV = REQUIRED_SCOPE;
  process.env.OAUTH2_BYPASS_PATHS_CSV = "/health";
  process.env.OAUTH2_JWKS_JSON = "";
  process.env.OAUTH2_JWKS_URI = `${args.issuer}/protocol/openid-connect/certs`;

  try {
    const {
      createOAuthDpopAuthMiddleware,
      createOAuthScopeAuthorizationMiddleware,
    } = await import("../src/security/oauthDpop.js");
    app.use(createOAuthDpopAuthMiddleware());
    app.use(createOAuthScopeAuthorizationMiddleware());
    app.get("/articles/page", (request, response) => response.json({
      subject: request.oauth?.subject,
      clientId: request.oauth?.clientId,
      scopes: request.oauth?.scopes,
    }));

    const proof = await createDpopProof({
      url: resourceUrl,
      method: "GET",
      privateKey: args.privateKey,
      publicJwk: args.publicJwk,
      accessToken: args.accessToken,
    });
    const send = () => fetch(`${resourceUrl}?limit=1`, {
      headers: {
        authorization: `DPoP ${args.accessToken}`,
        DPoP: proof,
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });

    const accepted = await send();
    const acceptedBody = await readJson(accepted);
    assertCondition(accepted.status === 200, `Project OAuth middleware rejected the Keycloak DPoP token (${accepted.status})`);
    assertCondition(acceptedBody.clientId === args.expectedClientId, "Project middleware exposed an unexpected OAuth client identity");
    const acceptedScopes = Array.isArray(acceptedBody.scopes) ? acceptedBody.scopes.map(String) : [];
    assertCondition(acceptedScopes.includes(REQUIRED_SCOPE), "Project middleware did not retain news:read");

    const replay = await send();
    assertCondition(replay.status === 401, "Project OAuth middleware did not reject a reused DPoP proof");
  } finally {
    await closeServer(server);
  }
}

async function deleteEphemeralObject(
  baseUrl: string,
  adminToken: string,
  collection: "clients" | "users",
  id: string,
): Promise<void> {
  if (!id) return;
  await adminRequest(
    baseUrl,
    adminToken,
    `/admin/realms/${encodeURIComponent(REALM)}/${collection}/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    [204, 404],
  );
}

async function main(): Promise<void> {
  assertCondition(/^[A-Za-z0-9._-]{1,64}$/.test(REALM), "KEYCLOAK_TEST_REALM has an invalid value");
  const baseUrl = keycloakBaseUrl();
  const issuer = `${baseUrl}/realms/${REALM}`;
  await waitForRealm(issuer);
  const adminToken = await adminAccessToken(baseUrl);
  await assertPermanentClientContract(baseUrl, adminToken);

  const suffix = crypto.randomBytes(10).toString("hex");
  const ephemeralClientId = `dpop-contract-${suffix}`;
  const ephemeralUsername = `dpop-user-${suffix}@integration.invalid`;
  const ephemeralPassword = crypto.randomBytes(36).toString("base64url");
  let ephemeralClientUuid = "";
  let ephemeralUserUuid = "";

  try {
    ephemeralClientUuid = await createEphemeralClient(baseUrl, adminToken, ephemeralClientId);
    await attachLeastPrivilegeScopes(baseUrl, adminToken, ephemeralClientUuid);
    ephemeralUserUuid = await createEphemeralUser(baseUrl, adminToken, ephemeralUsername, ephemeralPassword);

    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const expectedJkt = await calculateJwkThumbprint(publicJwk, "sha256");
    const tokenResponse = await obtainDpopToken({
      issuer,
      clientId: ephemeralClientId,
      username: ephemeralUsername,
      password: ephemeralPassword,
      privateKey,
      publicJwk,
    });
    const accessToken = assertDpopToken(tokenResponse, expectedJkt, ephemeralClientId, issuer);
    await assertProjectMiddlewareAccepts({
      issuer,
      accessToken,
      privateKey,
      publicJwk,
      expectedClientId: ephemeralClientId,
    });
  } finally {
    // Keycloak's short-lived bootstrap-admin token can expire while Argon2
    // hashes the ephemeral user's password on constrained CI runners. Refresh
    // it before cleanup so the test cannot leave identities behind.
    const cleanupAdminToken = await adminAccessToken(baseUrl);
    await deleteEphemeralObject(baseUrl, cleanupAdminToken, "users", ephemeralUserUuid);
    await deleteEphemeralObject(baseUrl, cleanupAdminToken, "clients", ephemeralClientUuid);
  }

  process.stdout.write(`${JSON.stringify({
    realm: REALM,
    permanentClient: PERMANENT_CLIENT_ID,
    permanentFlow: "authorization_code_pkce_s256",
    tokenType: "DPoP",
    confirmationThumbprintMatched: true,
    requiredScope: REQUIRED_SCOPE,
    protectedRoute: "/articles/page",
    replayRejected: true,
    ephemeralObjectsDeleted: true,
  }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`Keycloak DPoP integration contract failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
