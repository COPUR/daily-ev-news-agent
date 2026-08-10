import http from "node:http";
import express from "express";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { env } from "../config/env.js";
import { McpOidcTokenVerifier } from "../infrastructure/security/mcpOidcTokenVerifier.js";
import { createEditorialHitlMcpServer } from "./editorialHitlMcp.js";
import { createEditorialHitlRuntime } from "./editorialHitlRuntime.js";

const DEFAULT_SCOPES = {
  read: "daily-ev:editorial:read",
  review: "daily-ev:editorial:review",
  publish: "daily-ev:x:publish",
} as const;

function httpConfig() {
  const host = String(process.env.EDITORIAL_MCP_HTTP_HOST || "127.0.0.1").trim();
  const port = Number(process.env.EDITORIAL_MCP_HTTP_PORT || 3001);
  const publicUrl = new URL(String(process.env.EDITORIAL_MCP_PUBLIC_URL || `http://127.0.0.1:${port}/mcp`));
  const issuer = String(process.env.EDITORIAL_MCP_OAUTH_ISSUER || env.OAUTH2_ISSUER_URL || "").trim().replace(/\/+$/, "");
  const audience = String(process.env.EDITORIAL_MCP_OAUTH_AUDIENCE || env.OAUTH2_AUDIENCE || "").trim();
  const jwksUri = String(process.env.EDITORIAL_MCP_OAUTH_JWKS_URI || env.OAUTH2_JWKS_URI || (issuer ? `${issuer}/protocol/openid-connect/certs` : "")).trim();
  const jwksJson = String(process.env.EDITORIAL_MCP_OAUTH_JWKS_JSON || env.OAUTH2_JWKS_JSON || "").trim();
  const publicIsLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(publicUrl.hostname);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Editorial MCP HTTP port is invalid.");
  if (publicUrl.pathname !== "/mcp" || publicUrl.search || publicUrl.hash) {
    throw new Error("EDITORIAL_MCP_PUBLIC_URL must end with the exact /mcp resource path.");
  }
  if (!publicIsLoopback && publicUrl.protocol !== "https:") {
    throw new Error("Public editorial MCP requires an HTTPS resource URL.");
  }
  if (!issuer || !audience || (!jwksUri && !jwksJson)) {
    throw new Error("Editorial MCP HTTP requires OIDC issuer, audience, and JWKS configuration.");
  }
  if (!publicIsLoopback && new URL(issuer).protocol !== "https:") {
    throw new Error("Public editorial MCP requires an HTTPS OIDC issuer.");
  }
  const allowedHosts = [...new Set([
    publicUrl.hostname,
    ...String(process.env.EDITORIAL_MCP_ALLOWED_HOSTS_CSV || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  ])].map((value) => new URL(`http://${value}`).hostname);
  return { host, port, publicUrl, issuer, audience, jwksUri, jwksJson, allowedHosts };
}

async function main() {
  const config = httpConfig();
  const runtime = await createEditorialHitlRuntime();
  const verifier = new McpOidcTokenVerifier({
    issuer: config.issuer,
    audience: config.audience,
    resource: config.publicUrl.toString(),
    jwksUri: config.jwksUri,
    jwksJson: config.jwksJson,
    clockToleranceSeconds: env.OAUTH2_CLOCK_SKEW_SECONDS,
  });
  const app = createMcpExpressApp({ host: config.host, allowedHosts: config.allowedHosts });
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  const metadata = {
    resource: config.publicUrl.toString(),
    authorization_servers: [config.issuer],
    scopes_supported: Object.values(DEFAULT_SCOPES),
    bearer_methods_supported: ["header"],
  };
  app.get("/.well-known/oauth-protected-resource", (_request, response) => response.json(metadata));
  app.get("/.well-known/oauth-protected-resource/mcp", (_request, response) => response.json(metadata));
  app.get("/health", (_request, response) => response.json({ status: "ok", transport: "streamable-http" }));

  const bearer = requireBearerAuth({
    verifier,
    requiredScopes: [DEFAULT_SCOPES.read],
    resourceMetadataUrl: new URL("/.well-known/oauth-protected-resource/mcp", config.publicUrl).toString(),
  });
  app.all("/mcp", bearer, async (request, response) => {
    const server = createEditorialHitlMcpServer(runtime.service, {
      mode: "oauth_http",
      scopes: DEFAULT_SCOPES,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  const httpServer = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, resolve);
  });
  process.stderr.write(`[daily-ev-editorial-hitl-mcp] Streamable HTTP listening on ${config.host}:${config.port}.\n`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await runtime.close();
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
}

main().catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "Error";
  process.stderr.write(`[daily-ev-editorial-hitl-mcp] HTTP startup failed (${name}).\n`);
  process.exit(1);
});
