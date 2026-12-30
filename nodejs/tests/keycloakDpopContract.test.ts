import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type RealmClient = {
  clientId?: string;
  publicClient?: boolean;
  bearerOnly?: boolean;
  standardFlowEnabled?: boolean;
  directAccessGrantsEnabled?: boolean;
  implicitFlowEnabled?: boolean;
  serviceAccountsEnabled?: boolean;
  fullScopeAllowed?: boolean;
  redirectUris?: string[];
  webOrigins?: string[];
  attributes?: Record<string, string>;
  defaultClientScopes?: string[];
  optionalClientScopes?: string[];
  protocolMappers?: Array<{
    protocolMapper?: string;
    config?: Record<string, string>;
  }>;
};

type RealmExport = {
  realm?: string;
  clients?: RealmClient[];
  clientScopes?: Array<{
    name?: string;
    attributes?: Record<string, string>;
    protocolMappers?: Array<{ name?: string; protocolMapper?: string; config?: Record<string, string> }>;
  }>;
  users?: unknown[];
};

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const realmPath = path.join(repositoryRoot, "deploy/keycloak/realm-daily-ev.json");
const composePath = path.join(repositoryRoot, "docker-compose.auth-ui.yml");
const realm = JSON.parse(fs.readFileSync(realmPath, "utf8")) as RealmExport;
const compose = fs.readFileSync(composePath, "utf8");

const privilegedScopes = new Set([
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

function client(clientId: string): RealmClient {
  const matches = (realm.clients || []).filter((candidate) => candidate.clientId === clientId);
  expect(matches, `realm client ${clientId}`).toHaveLength(1);
  return matches[0];
}

describe("local Keycloak DPoP contract", () => {
  it("keeps the permanent SPA on authorization code + PKCE with mandatory DPoP", () => {
    const spa = client("daily-ev-spa");

    expect(spa.publicClient).toBe(true);
    expect(spa.bearerOnly ?? false).toBe(false);
    expect(spa.standardFlowEnabled).toBe(true);
    expect(spa.directAccessGrantsEnabled).toBe(false);
    expect(spa.implicitFlowEnabled).toBe(false);
    expect(spa.serviceAccountsEnabled).toBe(false);
    expect(spa.fullScopeAllowed).toBe(false);
    expect(spa.attributes?.["pkce.code.challenge.method"]).toBe("S256");
    expect(spa.attributes?.["dpop.bound.access.tokens"]).toBe("true");
    expect(spa.redirectUris).toEqual([
      "http://127.0.0.1:5173/",
      "http://localhost:5173/",
    ]);
    expect(spa.webOrigins).toEqual([
      "http://127.0.0.1:5173",
      "http://localhost:5173",
    ]);
  });

  it("attaches only the read application scope and emits the API audience", () => {
    const spa = client("daily-ev-spa");
    const configuredScopes = [
      ...(spa.defaultClientScopes || []),
      ...(spa.optionalClientScopes || []),
    ];

    expect(spa.defaultClientScopes).toEqual(["basic", "news:read"]);
    expect(configuredScopes.filter((scope) => privilegedScopes.has(scope))).toEqual([]);
    expect((realm.clientScopes || [])
      .filter((scope) => scope.attributes?.["include.in.token.scope"] === "true")
      .map((scope) => scope.name)).toEqual(["news:read"]);
    const basic = (realm.clientScopes || []).find((scope) => scope.name === "basic");
    expect(basic?.attributes?.["include.in.token.scope"]).toBe("false");
    expect(basic?.protocolMappers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "sub",
        protocolMapper: "oidc-sub-mapper",
        config: expect.objectContaining({ "access.token.claim": "true" }),
      }),
    ]));
    expect(spa.protocolMappers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        protocolMapper: "oidc-audience-mapper",
        config: expect.objectContaining({
          "included.client.audience": "daily-ev-api",
          "access.token.claim": "true",
          "id.token.claim": "false",
        }),
      }),
    ]));
  });

  it("keeps the audience client bearer-only and commits no test identities", () => {
    const api = client("daily-ev-api");

    expect(api.bearerOnly).toBe(true);
    expect(api.standardFlowEnabled).toBe(false);
    expect(api.directAccessGrantsEnabled).toBe(false);
    expect(api.implicitFlowEnabled).toBe(false);
    expect(api.serviceAccountsEnabled).toBe(false);
    expect(api.fullScopeAllowed).toBe(false);
    expect(realm.users || []).toEqual([]);
  });

  it("pins the local containers and uses current bootstrap-admin configuration", () => {
    expect(compose).toMatch(/quay\.io\/keycloak\/keycloak:26\.7\.2@sha256:[a-f0-9]{64}/);
    expect(compose).toMatch(/postgres:16\.14-alpine@sha256:[a-f0-9]{64}/);
    expect(compose).toContain("KC_BOOTSTRAP_ADMIN_USERNAME: ${KEYCLOAK_ADMIN_USERNAME:?set KEYCLOAK_ADMIN_USERNAME}");
    expect(compose).toContain("KC_BOOTSTRAP_ADMIN_PASSWORD: ${KEYCLOAK_ADMIN_PASSWORD:?set KEYCLOAK_ADMIN_PASSWORD}");
    expect(compose).toContain('127.0.0.1:${KEYCLOAK_HOST_PORT:-8080}:8080');
    expect(compose).not.toMatch(/^\s+KEYCLOAK_ADMIN(?:_PASSWORD)?:/m);
    expect(compose).not.toMatch(/^\s+-\s*["']?8080:8080/m);
  });

  it("tunes ephemeral integration Postgres against DinD fsync stalls without altering dev compose", () => {
    const runnerScript = fs.readFileSync(
      path.join(repositoryRoot, "scripts/run_keycloak_dpop_integration.sh"),
      "utf8",
    );
    expect(runnerScript).toContain("fsync=off");
    expect(runnerScript).toContain("synchronous_commit=off");
    expect(runnerScript).toContain("full_page_writes=off");
    expect(runnerScript).toContain("mem_limit: 1280m");
    expect(runnerScript).toContain("rm -f");
  });

  it("enforces verify-full TLS with prepared-statement safety between Keycloak and Postgres", () => {
    const runnerScript = fs.readFileSync(
      path.join(repositoryRoot, "scripts/run_keycloak_dpop_integration.sh"),
      "utf8",
    );
    expect(compose).toContain("sslmode=verify-full");
    expect(compose).toContain("sslrootcert=");
    expect(compose).toContain("prepareThreshold=0");
    expect(runnerScript).toContain("ssl=on");
    expect(runnerScript).toContain("ssl_cert_file=");
    expect(runnerScript).toContain("ssl_key_file=");
    expect(runnerScript).toContain("ca.crt");
    expect(runnerScript).toContain("DNS:keycloak-db");
  });
});
