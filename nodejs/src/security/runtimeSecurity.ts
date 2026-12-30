import net from "node:net";
import { validateHaMongoUri } from "../infrastructure/mongodb/haTopology.js";
import { validateOtelCollectorBackendSelection } from "../infrastructure/observability/otelCollectorSelection.js";
import {
  normalizeIssuerBoundJwksUri,
  normalizeOAuthPublicOrigin,
  normalizeOidcIssuer,
} from "./oidcSecurityPolicy.js";

type RuntimeSecurityConfiguration = {
  NODE_ENV: string;
  OTEL_COLLECTOR_PROFILE?: string;
  OTEL_TRACE_BACKEND?: string;
  OTEL_SERVICE_NAME?: string;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_PROTOCOL?: string;
  OTEL_TRACES_SAMPLER?: string;
  OTEL_TRACES_SAMPLER_ARG?: string | number;
  OTEL_SDK_DISABLED?: string | boolean;
  AUTH_MODE?: string;
  APP_PORT?: number;
  INTERNAL_METRICS_ENABLED?: boolean;
  INTERNAL_METRICS_HOST?: string;
  INTERNAL_METRICS_PORT?: number;
  OAUTH2_DPOP_ENABLED: boolean;
  OAUTH2_PUBLIC_ORIGIN?: string;
  OAUTH2_ISSUER_URL?: string;
  OAUTH2_AUDIENCE?: string;
  OAUTH2_JWKS_URI?: string;
  OAUTH2_JWKS_JSON?: string;
  OAUTH2_REQUIRED_SCOPES: string[];
  CORS_ALLOWED_ORIGINS: string[];
  APP_TRUST_PROXY_CIDRS: string[];
  SERVE_DASHBOARD_STATIC?: boolean;
  MONGODB_URI: string;
  INTERNAL_AUTH_USERNAME?: string;
  INTERNAL_AUTH_PASSWORD?: string;
  INTERNAL_AUTH_PASSWORD_HASH?: string;
  INTERNAL_AUTH_TEST_USERNAME?: string;
  INTERNAL_AUTH_TEST_PASSWORD?: string;
  INTERNAL_AUTH_TEST_PASSWORD_HASH?: string;
  INTERNAL_AUTH_TEST_OWNER_USERNAME?: string;
  INTERNAL_AUTH_TEST_OWNER_PASSWORD?: string;
  INTERNAL_AUTH_TEST_OWNER_PASSWORD_HASH?: string;
  INTERNAL_AUTH_JWT_SECRET?: string;
  INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK?: boolean;
  INTERNAL_AUTH_PASSKEY_ENABLED?: boolean;
  INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED?: boolean;
  INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS: string[];
  RUNTIME_SECRETS_MASTER_KEY?: string;
  RUNTIME_CONFIG_WRITABLE?: boolean;
  SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH?: boolean;
  CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH?: boolean;
  EVENT_OUTBOX_ENABLED?: boolean;
  EVENT_OUTBOX_DISPATCHER_ENABLED?: boolean;
  EVENT_BROKER_PROVIDER?: string;
  EVENT_BROKER_ROUTING_MODE?: string;
  EVENT_BROKER_GUARDRAIL_MODE?: string;
  EVENT_BROKER_RABBITMQ_TOPICS?: string[];
  EVENT_BROKER_KAFKA_TOPICS?: string[];
  RABBITMQ_URL?: string;
};

function hasDeploymentPlaceholder(value: string): boolean {
  return /(?:^|[^a-z])replace_(?:me|with)(?:_|$)/i.test(String(value || ""));
}

function isValidOAuthAudience(value: unknown): boolean {
  const audience = String(value || "").trim();
  return /^[\x21-\x7e]{1,200}$/.test(audience) && !hasDeploymentPlaceholder(audience);
}

const trustedProxyPrivateIpv4 = new net.BlockList();
trustedProxyPrivateIpv4.addSubnet("10.0.0.0", 8, "ipv4");
trustedProxyPrivateIpv4.addSubnet("169.254.0.0", 16, "ipv4");
trustedProxyPrivateIpv4.addSubnet("172.16.0.0", 12, "ipv4");
trustedProxyPrivateIpv4.addSubnet("192.168.0.0", 16, "ipv4");

const trustedProxyLoopbackIpv4 = new net.BlockList();
trustedProxyLoopbackIpv4.addSubnet("127.0.0.0", 8, "ipv4");

const trustedProxyPrivateIpv6 = new net.BlockList();
trustedProxyPrivateIpv6.addSubnet("fc00::", 7, "ipv6");
trustedProxyPrivateIpv6.addSubnet("fe80::", 10, "ipv6");

function isValidProxyCidr(value: string): boolean {
  const candidate = String(value || "").trim();
  if (!candidate || hasDeploymentPlaceholder(candidate)) return false;
  const separator = candidate.lastIndexOf("/");
  if (separator <= 0 || separator === candidate.length - 1) return false;
  const address = candidate.slice(0, separator);
  const prefix = Number(candidate.slice(separator + 1));
  const family = net.isIP(address);
  if (!Number.isInteger(prefix) || (family !== 4 && family !== 6)) return false;

  try {
    if (family === 4) {
      if (prefix < 16 || prefix > 32) return false;
      if (trustedProxyLoopbackIpv4.check(address, "ipv4")) {
        // A loopback proxy is a single local process, not the entire 127/8
        // address space. Trust only its exact address.
        return prefix === 32;
      }
      return trustedProxyPrivateIpv4.check(address, "ipv4");
    }

    if (prefix < 64 || prefix > 128) return false;
    if (address === "::1") return prefix === 128;
    // IPv4-mapped IPv6, unspecified, global, documentation, and multicast
    // ranges are intentionally absent from this allowlist.
    return trustedProxyPrivateIpv6.check(address, "ipv6");
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true; // 12f-allow: loopback hostname predicate
  const family = net.isIP(normalized);
  if (family !== 4 && family !== 6) return false;
  const loopbackAddresses = new net.BlockList();
  loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
  loopbackAddresses.addAddress("::1", "ipv6");
  loopbackAddresses.addSubnet("::ffff:7f00:0", 104, "ipv6");
  return loopbackAddresses.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

function isExactProductionPasskeyOrigin(value: string): boolean {
  const candidate = String(value || "").trim().replace(/\/+$/, "");
  if (!candidate || hasDeploymentPlaceholder(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:"
      && !parsed.username
      && !parsed.password
      && parsed.pathname === "/"
      && !parsed.search
      && !parsed.hash
      && !isLoopbackHostname(parsed.hostname)
      && parsed.origin === candidate;
  } catch {
    return false;
  }
}

function decodedBase64Length(value: string): number {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return 0;
  try {
    const decoded = Buffer.from(value, "base64");
    return decoded.toString("base64") === value ? decoded.length : 0;
  } catch {
    return 0;
  }
}

function isValidScryptRecoveryHash(value: string): boolean {
  const parts = String(value || "").trim().split("$");
  return parts.length === 3
    && parts[0] === "scrypt"
    && decodedBase64Length(parts[1] || "") >= 16
    && decodedBase64Length(parts[2] || "") >= 32;
}

function isSecureRabbitMqUri(value: unknown): boolean {
  const raw = String(value || "").trim();
  if (!raw || hasDeploymentPlaceholder(raw) || /rejectUnauthorized\s*=\s*false/i.test(raw)) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "amqps:"
      && Boolean(url.username)
      && Boolean(url.password)
      && Boolean(url.hostname)
      && (!url.port || url.port === "5671")
      && !url.hash;
  } catch {
    return false;
  }
}

export function productionSecurityConfigurationErrors(config: RuntimeSecurityConfiguration): string[] {
  if (config.NODE_ENV !== "production") return [];
  const errors: string[] = [];
  if (!config.OAUTH2_DPOP_ENABLED) errors.push("OAUTH2_DPOP_ENABLED must be true");
  if (!config.SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH) {
    errors.push("SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH must be true");
  }
  if (!config.CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH) {
    errors.push("CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH must be true");
  }
  if (config.RUNTIME_CONFIG_WRITABLE !== false) {
    errors.push("RUNTIME_CONFIG_WRITABLE must be false");
  }
  if (!config.INTERNAL_METRICS_ENABLED) {
    errors.push("INTERNAL_METRICS_ENABLED must be true");
  }
  if (!["127.0.0.1", "::1", "0.0.0.0", "::"].includes(String(config.INTERNAL_METRICS_HOST || "").trim())) {
    errors.push("INTERNAL_METRICS_HOST must be an explicit local or pod listener address");
  }
  if (
    !Number.isInteger(config.INTERNAL_METRICS_PORT)
    || Number(config.INTERNAL_METRICS_PORT) < 1024
    || Number(config.INTERNAL_METRICS_PORT) > 65535
    || Number(config.INTERNAL_METRICS_PORT) === Number(config.APP_PORT)
  ) {
    errors.push("INTERNAL_METRICS_PORT must be a dedicated unprivileged port");
  }
  if (!config.EVENT_OUTBOX_ENABLED || !config.EVENT_OUTBOX_DISPATCHER_ENABLED) {
    errors.push("EVENT_OUTBOX_ENABLED and EVENT_OUTBOX_DISPATCHER_ENABLED must be true");
  }
  if (
    config.EVENT_BROKER_PROVIDER !== "rabbitmq"
    || config.EVENT_BROKER_ROUTING_MODE !== "fixed"
    || config.EVENT_BROKER_GUARDRAIL_MODE !== "strict"
  ) {
    errors.push("Production outbox delivery requires fixed strict RabbitMQ routing");
  }
  if (
    !Array.isArray(config.EVENT_BROKER_RABBITMQ_TOPICS)
    || !config.EVENT_BROKER_RABBITMQ_TOPICS.includes("*")
    || (config.EVENT_BROKER_KAFKA_TOPICS?.length || 0) > 0
  ) {
    errors.push("Production fixed RabbitMQ routing must explicitly cover every outbox topic");
  }
  if (!isSecureRabbitMqUri(config.RABBITMQ_URL)) {
    errors.push("RABBITMQ_URL must be an authenticated amqps:// endpoint on port 5671");
  }
  if (config.SERVE_DASHBOARD_STATIC !== false) {
    errors.push("SERVE_DASHBOARD_STATIC must be false");
  }
  if (!String(config.OAUTH2_PUBLIC_ORIGIN || "").trim()) errors.push("OAUTH2_PUBLIC_ORIGIN is required");
  if (!String(config.OAUTH2_ISSUER_URL || "").trim()) errors.push("OAUTH2_ISSUER_URL is required");
  if (!isValidOAuthAudience(config.OAUTH2_AUDIENCE)) {
    errors.push("OAUTH2_AUDIENCE must be an explicit non-placeholder resource audience");
  }
  if (!String(config.OAUTH2_JWKS_URI || "").trim() && !String(config.OAUTH2_JWKS_JSON || "").trim()) {
    errors.push("OAUTH2_JWKS_URI or OAUTH2_JWKS_JSON is required");
  }
  if (!Array.isArray(config.OAUTH2_REQUIRED_SCOPES) || config.OAUTH2_REQUIRED_SCOPES.length === 0) {
    errors.push("OAUTH2_REQUIRED_SCOPES_CSV must contain at least one scope");
  }
  try {
    if (config.OAUTH2_PUBLIC_ORIGIN) normalizeOAuthPublicOrigin(config.OAUTH2_PUBLIC_ORIGIN);
    if (config.OAUTH2_ISSUER_URL) normalizeOidcIssuer(config.OAUTH2_ISSUER_URL);
    if (config.OAUTH2_ISSUER_URL && config.OAUTH2_JWKS_URI && !config.OAUTH2_JWKS_JSON) {
      normalizeIssuerBoundJwksUri({
        issuer: config.OAUTH2_ISSUER_URL,
        jwksUri: config.OAUTH2_JWKS_URI,
      });
    }
  } catch (error) {
    errors.push(String(error instanceof Error ? error.message : error));
  }
  if (!Array.isArray(config.CORS_ALLOWED_ORIGINS) || config.CORS_ALLOWED_ORIGINS.length === 0) {
    errors.push("CORS_ALLOWED_ORIGINS_CSV must contain an explicit HTTPS origin");
  } else {
    if (config.CORS_ALLOWED_ORIGINS.includes("*")) errors.push("CORS wildcard is forbidden");
    if (config.CORS_ALLOWED_ORIGINS.some((origin) => !isExactProductionPasskeyOrigin(origin))) {
      errors.push("CORS origins must be exact non-loopback HTTPS origins without credentials, paths, or placeholders");
    }
  }
  if (!Array.isArray(config.APP_TRUST_PROXY_CIDRS) || config.APP_TRUST_PROXY_CIDRS.length === 0) {
    errors.push("APP_TRUST_PROXY_CIDRS_CSV must contain the exact ingress proxy CIDR");
  } else if (config.APP_TRUST_PROXY_CIDRS.some((cidr) => !isValidProxyCidr(cidr))) {
    errors.push("APP_TRUST_PROXY_CIDRS_CSV contains an invalid or overly broad CIDR");
  }
  if (
    !Array.isArray(config.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS)
    || config.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS.length === 0
    || config.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS.some((origin) => !isExactProductionPasskeyOrigin(origin))
  ) {
    errors.push("INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV must contain only exact non-loopback HTTPS origins");
  }
  const mongoValidation = validateHaMongoUri(config.MONGODB_URI, {
    requireAuth: true,
    requireTls: true,
    minSeedHosts: 3,
  });
  for (const mongoError of mongoValidation.errors) {
    errors.push(mongoError);
  }
  if (String(config.AUTH_MODE || "").trim().toLowerCase() === "local-issuer") {
    errors.push("AUTH_MODE=local-issuer is forbidden in production");
  }
  if (String(config.INTERNAL_AUTH_PASSWORD || "").trim()) errors.push("INTERNAL_AUTH_PASSWORD plaintext mode is forbidden");
  if (String(config.INTERNAL_AUTH_TEST_PASSWORD || "").trim()) {
    errors.push("INTERNAL_AUTH_TEST_PASSWORD plaintext test operator mode is forbidden in production");
  }
  if (String(config.INTERNAL_AUTH_TEST_PASSWORD_HASH || "").trim()) {
    errors.push("INTERNAL_AUTH_TEST_PASSWORD_HASH test operator mode is forbidden in production");
  }
  if (String(config.INTERNAL_AUTH_TEST_OWNER_USERNAME || "").trim() || String(config.INTERNAL_AUTH_TEST_OWNER_PASSWORD || "").trim()) {
    errors.push("INTERNAL_AUTH_TEST_OWNER plaintext test owner mode is forbidden in production");
  }
  if (String(config.INTERNAL_AUTH_TEST_OWNER_PASSWORD_HASH || "").trim()) {
    errors.push("INTERNAL_AUTH_TEST_OWNER_PASSWORD_HASH test owner mode is forbidden in production");
  }
  const username = String(config.INTERNAL_AUTH_USERNAME || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/.test(username) || hasDeploymentPlaceholder(username)) {
    errors.push("INTERNAL_AUTH_USERNAME must be an explicit safe operator identity");
  }
  const jwtSecret = String(config.INTERNAL_AUTH_JWT_SECRET || "").trim();
  if (Buffer.byteLength(jwtSecret, "utf8") < 32 || hasDeploymentPlaceholder(jwtSecret)) {
    errors.push("INTERNAL_AUTH_JWT_SECRET must contain at least 32 non-placeholder bytes");
  }
  const passwordHash = String(config.INTERNAL_AUTH_PASSWORD_HASH || "").trim();
  const validRecoveryHash = isValidScryptRecoveryHash(passwordHash);
  if (passwordHash && !validRecoveryHash) {
    errors.push("INTERNAL_AUTH_PASSWORD_HASH must be a valid scrypt recovery hash");
  }
  const validPasskeyBootstrap = Boolean(
    config.INTERNAL_AUTH_PASSKEY_ENABLED
    && config.INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED
    && config.INTERNAL_AUTH_REQUIRE_PRIVATE_NETWORK
    && config.INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS?.every(isExactProductionPasskeyOrigin),
  );
  if (!validRecoveryHash && !validPasskeyBootstrap) {
    errors.push("A valid scrypt recovery hash or explicit private-network passkey bootstrap is required");
  }
  const masterKey = String(config.RUNTIME_SECRETS_MASTER_KEY || "");
  if (masterKey && (Buffer.byteLength(masterKey, "utf8") < 32 || hasDeploymentPlaceholder(masterKey))) {
    errors.push("RUNTIME_SECRETS_MASTER_KEY must contain at least 32 non-placeholder bytes");
  }
  try {
    validateOtelCollectorBackendSelection({
      NODE_ENV: config.NODE_ENV,
      OTEL_COLLECTOR_PROFILE: config.OTEL_COLLECTOR_PROFILE,
      OTEL_TRACE_BACKEND: config.OTEL_TRACE_BACKEND,
      OTEL_SERVICE_NAME: config.OTEL_SERVICE_NAME,
      OTEL_EXPORTER_OTLP_ENDPOINT: config.OTEL_EXPORTER_OTLP_ENDPOINT,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      OTEL_EXPORTER_OTLP_PROTOCOL: config.OTEL_EXPORTER_OTLP_PROTOCOL,
      OTEL_TRACES_SAMPLER: config.OTEL_TRACES_SAMPLER,
      OTEL_TRACES_SAMPLER_ARG: config.OTEL_TRACES_SAMPLER_ARG == null ? undefined : String(config.OTEL_TRACES_SAMPLER_ARG),
      OTEL_SDK_DISABLED: config.OTEL_SDK_DISABLED == null ? undefined : String(config.OTEL_SDK_DISABLED),
    });
  } catch (error) {
    errors.push(String(error instanceof Error ? error.message : error));
  }
  return errors;
}

export function assertProductionSecurityConfiguration(config: RuntimeSecurityConfiguration): void {
  const errors = productionSecurityConfigurationErrors(config);
  if (errors.length > 0) {
    throw new Error(`Production security configuration rejected: ${errors.join("; ")}`);
  }
}
