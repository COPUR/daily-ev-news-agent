import { describe, expect, it } from "vitest";
import { productionSecurityConfigurationErrors } from "../src/security/runtimeSecurity.js";

const validScryptHash = `scrypt$${Buffer.alloc(16, 1).toString("base64")}$${Buffer.alloc(64, 2).toString("base64")}`;
const strongTestSecret = Buffer.alloc(32, 7).toString("base64");

const secureProductionConfig = {
  NODE_ENV: "production",
  APP_PORT: 8000,
  INTERNAL_METRICS_ENABLED: true,
  INTERNAL_METRICS_HOST: "0.0.0.0",
  INTERNAL_METRICS_PORT: 9090,
  OAUTH2_DPOP_ENABLED: true,
  OAUTH2_PUBLIC_ORIGIN: "https://api.example.test",
  OAUTH2_ISSUER_URL: "https://identity.example.test/realms/news",
  OAUTH2_AUDIENCE: "daily-ev-api",
  OAUTH2_JWKS_URI: "https://identity.example.test/realms/news/protocol/openid-connect/certs",
  OAUTH2_REQUIRED_SCOPES: ["news:read"],
  CORS_ALLOWED_ORIGINS: ["https://news.example.test"],
  APP_TRUST_PROXY_CIDRS: ["10.42.7.19/32"],
  SERVE_DASHBOARD_STATIC: false,
  MONGODB_URI: "mongodb://news_user:secret@mongo-0.example.test:27017,mongo-1.example.test:27017,mongo-2.example.test:27017/news?replicaSet=rs0&tls=true&w=majority&journal=true",
  INTERNAL_AUTH_USERNAME: "platform-admin",
  INTERNAL_AUTH_PASSWORD_HASH: validScryptHash,
  INTERNAL_AUTH_JWT_SECRET: strongTestSecret,
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK: true,
  INTERNAL_AUTH_PASSKEY_ENABLED: true,
  INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: false,
  INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["https://news.example.test"],
  RUNTIME_SECRETS_MASTER_KEY: strongTestSecret,
  RUNTIME_CONFIG_WRITABLE: false,
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: true,
  CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: true,
  EVENT_OUTBOX_ENABLED: true,
  EVENT_OUTBOX_DISPATCHER_ENABLED: true,
  EVENT_BROKER_PROVIDER: "rabbitmq",
  EVENT_BROKER_ROUTING_MODE: "fixed",
  EVENT_BROKER_GUARDRAIL_MODE: "strict",
  EVENT_BROKER_RABBITMQ_TOPICS: ["*"],
  EVENT_BROKER_KAFKA_TOPICS: [],
  RABBITMQ_URL: "amqps://outbox_app:secret@rabbitmq.example.test:5671/daily-ev",
};

describe("production runtime security policy", () => {
  it("accepts a fail-closed production configuration", () => {
    expect(productionSecurityConfigurationErrors(secureProductionConfig)).toEqual([]);
  });

  it("does not impose production deployment requirements on local tests", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      NODE_ENV: "test",
      OAUTH2_DPOP_ENABLED: false,
      SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: false,
      CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: false,
      RUNTIME_CONFIG_WRITABLE: true,
      INTERNAL_METRICS_ENABLED: false,
      INTERNAL_METRICS_HOST: "metrics.example.test",
      INTERNAL_METRICS_PORT: 8000,
      SERVE_DASHBOARD_STATIC: true,
      OAUTH2_PUBLIC_ORIGIN: "",
      CORS_ALLOWED_ORIGINS: ["*"],
      MONGODB_URI: "mongodb://127.0.0.1/news",
    })).toEqual([]);
  });

  it("rejects unauthenticated transport, wildcard CORS, weak passwords, and weak master keys", () => {
    const errors = productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      OAUTH2_DPOP_ENABLED: false,
      SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: false,
      CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: false,
      RUNTIME_CONFIG_WRITABLE: true,
      INTERNAL_METRICS_ENABLED: false,
      INTERNAL_METRICS_HOST: "metrics.example.test",
      INTERNAL_METRICS_PORT: 8000,
      SERVE_DASHBOARD_STATIC: true,
      OAUTH2_PUBLIC_ORIGIN: "",
      OAUTH2_ISSUER_URL: "",
      OAUTH2_AUDIENCE: "REPLACE_WITH_API_AUDIENCE",
      OAUTH2_JWKS_URI: "",
      OAUTH2_REQUIRED_SCOPES: [],
      CORS_ALLOWED_ORIGINS: ["*", "http://news.example.test"],
      APP_TRUST_PROXY_CIDRS: [],
      MONGODB_URI: "mongodb://mongo.example.test/news",
      INTERNAL_AUTH_USERNAME: "",
      INTERNAL_AUTH_PASSWORD: "plaintext",
      INTERNAL_AUTH_PASSWORD_HASH: "sha256$salt$digest",
      INTERNAL_AUTH_JWT_SECRET: "short",
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["http://localhost:8000"],
      RUNTIME_SECRETS_MASTER_KEY: "short",
    });

    expect(errors).toEqual(expect.arrayContaining([
      "OAUTH2_DPOP_ENABLED must be true",
      "SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH must be true",
      "CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH must be true",
      "RUNTIME_CONFIG_WRITABLE must be false",
      "INTERNAL_METRICS_ENABLED must be true",
      "INTERNAL_METRICS_HOST must be an explicit local or pod listener address",
      "INTERNAL_METRICS_PORT must be a dedicated unprivileged port",
      "SERVE_DASHBOARD_STATIC must be false",
      "OAUTH2_PUBLIC_ORIGIN is required",
      "OAUTH2_ISSUER_URL is required",
      "OAUTH2_AUDIENCE must be an explicit non-placeholder resource audience",
      "OAUTH2_JWKS_URI or OAUTH2_JWKS_JSON is required",
      "OAUTH2_REQUIRED_SCOPES_CSV must contain at least one scope",
      "CORS wildcard is forbidden",
      "CORS origins must be exact non-loopback HTTPS origins without credentials, paths, or placeholders",
      "APP_TRUST_PROXY_CIDRS_CSV must contain the exact ingress proxy CIDR",
      "INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV must contain only exact non-loopback HTTPS origins",
      "MONGODB_URI must include a database identity",
      "MONGODB_URI must require TLS",
      "INTERNAL_AUTH_PASSWORD plaintext mode is forbidden",
      "INTERNAL_AUTH_USERNAME must be an explicit safe operator identity",
      "INTERNAL_AUTH_JWT_SECRET must contain at least 32 non-placeholder bytes",
      "INTERNAL_AUTH_PASSWORD_HASH must be a valid scrypt recovery hash",
      "A valid scrypt recovery hash or explicit private-network passkey bootstrap is required",
      "RUNTIME_SECRETS_MASTER_KEY must contain at least 32 non-placeholder bytes",
    ]));
  });

  it("requires the legacy static dashboard to remain disabled in production", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      SERVE_DASHBOARD_STATIC: true,
    })).toContain("SERVE_DASHBOARD_STATIC must be false");

    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      SERVE_DASHBOARD_STATIC: false,
    })).not.toContain("SERVE_DASHBOARD_STATIC must be false");
  });

  it("requires a connected-capable authenticated TLS broker configuration in production", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      EVENT_BROKER_PROVIDER: "kafka",
      EVENT_BROKER_ROUTING_MODE: "policy",
      EVENT_BROKER_GUARDRAIL_MODE: "warn",
      EVENT_BROKER_RABBITMQ_TOPICS: [],
      RABBITMQ_URL: "amqp://127.0.0.1:5672",
    })).toEqual(expect.arrayContaining([
      "Production outbox delivery requires fixed strict RabbitMQ routing",
      "Production fixed RabbitMQ routing must explicitly cover every outbox topic",
      "RABBITMQ_URL must be an authenticated amqps:// endpoint on port 5671",
    ]));
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      EVENT_OUTBOX_DISPATCHER_ENABLED: false,
    })).toContain("EVENT_OUTBOX_ENABLED and EVENT_OUTBOX_DISPATCHER_ENABLED must be true");
  });

  it("rejects missing proxy trust and non-production passkey origins", () => {
    const errors = productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      APP_TRUST_PROXY_CIDRS: [],
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["http://localhost:8000"],
    });

    expect(errors).toContain("APP_TRUST_PROXY_CIDRS_CSV must contain the exact ingress proxy CIDR");
    expect(errors).toContain(
      "INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV must contain only exact non-loopback HTTPS origins",
    );
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["https://[::ffff:127.0.0.1]"],
    })).toContain(
      "INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV must contain only exact non-loopback HTTPS origins",
    );
  });

  it("rejects broad or placeholder proxy trust and passkey origins", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      APP_TRUST_PROXY_CIDRS: ["0.0.0.0/0"],
      INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: ["REPLACE_WITH_EXACT_HTTPS_DASHBOARD_ORIGIN"],
    })).toEqual(expect.arrayContaining([
      "APP_TRUST_PROXY_CIDRS_CSV contains an invalid or overly broad CIDR",
      "INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV must contain only exact non-loopback HTTPS origins",
    ]));
  });

  it.each([
    "REPLACE_WITH_DEPLOYED_DPOP_SPA_HTTPS_ORIGIN",
    "http://news.example.test",
    "https://localhost:5173",
    "https://user:password@news.example.test",
    "https://news.example.test/dashboard",
  ])("rejects non-exact or placeholder production CORS origin %s", (origin) => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      CORS_ALLOWED_ORIGINS: [origin],
    })).toContain(
      "CORS origins must be exact non-loopback HTTPS origins without credentials, paths, or placeholders",
    );
  });

  it.each([
    "0.0.0.0/0",
    "0.0.0.0/1",
    "::/0",
    "::/1",
    "8.0.0.0/8",
    "203.0.113.0/24",
    "10.0.0.0/8",
    "127.0.0.0/8",
    "::ffff:7f00:1/128",
  ])("rejects public, unspecified, mapped, or overly broad proxy CIDR %s", (cidr) => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      APP_TRUST_PROXY_CIDRS: [cidr],
    })).toContain("APP_TRUST_PROXY_CIDRS_CSV contains an invalid or overly broad CIDR");
  });

  it.each([
    "10.42.0.0/16",
    "172.20.4.19/32",
    "192.168.50.0/24",
    "169.254.25.8/32",
    "127.0.0.1/32",
    "fd42:12ab:34cd::/64",
    "fe80::/64",
    "::1/128",
  ])("accepts a bounded private, link-local, or exact loopback ingress CIDR %s", (cidr) => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      APP_TRUST_PROXY_CIDRS: [cidr],
    })).not.toContain("APP_TRUST_PROXY_CIDRS_CSV contains an invalid or overly broad CIDR");
  });

  it("requires an explicit username, JWT key, and usable recovery path", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      INTERNAL_AUTH_USERNAME: "REPLACE_WITH_INTERNAL_AUTH_USERNAME",
      INTERNAL_AUTH_JWT_SECRET: "REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES",
      INTERNAL_AUTH_PASSWORD_HASH: "",
    })).toEqual(expect.arrayContaining([
      "INTERNAL_AUTH_USERNAME must be an explicit safe operator identity",
      "INTERNAL_AUTH_JWT_SECRET must contain at least 32 non-placeholder bytes",
      "A valid scrypt recovery hash or explicit private-network passkey bootstrap is required",
    ]));
  });

  it("accepts explicit private-network passkey bootstrap as the recovery path", () => {
    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      INTERNAL_AUTH_PASSWORD_HASH: "",
      INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED: true,
    })).toEqual([]);
  });

  it("enforces HA replica-set topology, majority write concern, and TLS on production MONGODB_URI", () => {
    const errors = productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      MONGODB_URI: "mongodb://news_user:secret@mongo-0.example.test:27017/news?directConnection=true&tls=true&w=1&j=false&retryWrites=false",
    });

    expect(errors).toEqual(expect.arrayContaining([
      "MONGODB_URI must not enable directConnection=true in HA mode",
      "MONGODB_URI must specify replicaSet for non-SRV replica set discovery",
      "MONGODB_URI must list at least 3 seed hosts for non-SRV replica set discovery",
      "MONGODB_URI must not weaken write concern below majority",
      "MONGODB_URI must not disable journaled writes",
      "MONGODB_URI must not disable retryWrites",
    ]));

    expect(productionSecurityConfigurationErrors({
      ...secureProductionConfig,
      MONGODB_URI: "mongodb+srv://news_user:secret@cluster0.example.test/news?w=majority&retryWrites=true",
    })).toEqual([]);
  });
});
