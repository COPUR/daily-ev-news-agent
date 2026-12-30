import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function collectFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function readAll(files) {
  return files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
}

test("RULE-DB-14 applicability ADR documents MongoDB-only app data and relational RLS trigger", () => {
  const adrFiles = collectFiles(path.join(repoRoot, "docs", "adr"), [".md"]);
  const adrText = readAll(adrFiles);
  assert.match(
    adrText,
    /RULE-DB-14/,
    "Expected an ADR under docs/adr/ recording the RULE-DB-14 applicability decision"
  );
  assert.match(
    adrText,
    /FORCE ROW LEVEL SECURITY/i,
    "ADR must bind FORCE ROW LEVEL SECURITY if relational tenant tables are added later"
  );
  assert.match(
    adrText,
    /MongoDB/i,
    "ADR must record MongoDB as the application datastore with Postgres limited to Keycloak"
  );
});

test("RULE-DB-07 addendum enforces TLS verify-full, pooling compatibility, and zero SQL session state", () => {
  const authCompose = fs.readFileSync(path.join(repoRoot, "docker-compose.auth-ui.yml"), "utf8");
  const deployText = readAll(collectFiles(path.join(repoRoot, "deploy"), [".ini", ".yml", ".yaml", ".conf"]));
  const combined = `${authCompose}\n${deployText}`;

  assert.match(
    combined,
    /verify-full/,
    "RULE-DB-07 addendum: PostgreSQL connection config must enforce sslmode=verify-full"
  );
  assert.match(
    combined,
    /prepareThreshold=0|max_prepared_statements/,
    "RULE-DB-07 addendum: PgBouncer transaction pooling prepared-statement compatibility required"
  );

  const srcText = readAll(collectFiles(path.join(repoRoot, "nodejs", "src"), [".ts", ".js", ".mjs"]));
  assert.doesNotMatch(
    srcText,
    /\b(?:SET\s+LOCAL\s+app\.|pg_advisory_lock\s*\(|LISTEN\s+[a-z_]+|NOTIFY\s+[a-z_]+)/i,
    "RULE-DB-07 addendum: runtime code must not use session-level SET/LISTEN/NOTIFY/advisory locks"
  );
});

test("RULE-SEC-10 enables global compliance audit hook across domain mutations and unauthorized access", () => {
  const srcFiles = collectFiles(path.join(repoRoot, "nodejs", "src"), [".ts", ".js"]);
  const srcText = readAll(srcFiles);
  const hasGlobalComplianceHook =
    /RULE-SEC-10|complianceAudit|registerComplianceAuditPlugin|auditPlugin/i.test(srcText) &&
    /unauthorized|403|forbidden/i.test(srcText);
  assert.equal(
    hasGlobalComplianceHook,
    true,
    "RULE-SEC-10: global ORM/Mongoose compliance audit hook tracing unauthorized access and data changes is required"
  );
});

test("RULE-SEC-11 enforces fail-closed tenant resolution with membership verification and finally cleanup", () => {
  const cpoRoute = fs.readFileSync(
    path.join(repoRoot, "nodejs", "src", "routes", "cpoPricingEngine.ts"),
    "utf8"
  );
  const srcText = readAll(collectFiles(path.join(repoRoot, "nodejs", "src"), [".ts", ".js"]));

  assert.doesNotMatch(
    cpoRoute,
    /request\.query\.tenantId/,
    "RULE-SEC-11: cpoPricingEngine must not trust raw request.query.tenantId without verified tenant resolution"
  );
  assert.match(
    srcText,
    /X-Tenant-Id/i,
    "RULE-SEC-11: tenant resolution middleware must support verified X-Tenant-Id fallback"
  );
  assert.match(
    srcText,
    /tenant_id/,
    "RULE-SEC-11: tenant resolution must resolve signed IAM tenant_id claim when present"
  );
  assert.match(
    srcText,
    /finally\s*\{[\s\S]{0,400}(?:clearTenant|tenantContext|exitWith|disable)/i,
    "RULE-SEC-11: request tenant context must always be cleared in finally"
  );
});
