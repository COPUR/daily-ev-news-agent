import fs from "node:fs";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const nodeRoot = path.join(repositoryRoot, "nodejs");
const failures = [];

const forbiddenPaths = [
  "nodejs/prisma",
  "nodejs/prisma.config.ts",
  "nodejs/data/ev_news_node.db",
  "nodejs/tests/fixtures/ev_news_schema.db",
  "nodejs/.runtime/newsletter_documents.json",
  "nodejs/.runtime/dedup_engine.json",
  "nodejs/.runtime/cpo_pricing_engine.json",
  "nodejs/.runtime/eventing_engine.json",
];

for (const relativePath of forbiddenPaths) {
  if (fs.existsSync(path.join(repositoryRoot, relativePath))) {
    failures.push(`decommissioned storage artifact exists: ${relativePath}`);
  }
}

const scanRoots = [
  "nodejs/src",
  "nodejs/tests",
  "nodejs/scripts",
  "nodejs/dist",
  "nodejs/package.json",
  "nodejs/package-lock.json",
  "nodejs/Dockerfile",
  "nodejs/docker-compose.yml",
  "nodejs/.env.example",
  "docker-compose.yml",
  ".env.example",
  ".github/workflows",
  "k8s",
  "deploy",
];
const forbidden = /@prisma\/client|PrismaClient|node:sqlite|better-sqlite3|\bsqlite3\b|\bDATABASE_URL\b|\/app\/prisma|file:[^\s"']*\.db|(?:NEWSLETTER|DEDUP_ENGINE|CPO_PRICING|EVENTING)_NOSQL_PATH|(?:newsletter_documents|dedup_engine|cpo_pricing_engine|eventing_engine)\.json/gi;

function filesAt(target) {
  if (!fs.existsSync(target)) return [];
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  return fs.readdirSync(target, { withFileTypes: true }).flatMap((entry) =>
    filesAt(path.join(target, entry.name))
  );
}

for (const relativeRoot of scanRoots) {
  for (const file of filesAt(path.join(repositoryRoot, relativeRoot))) {
    if (!/\.(?:ts|tsx|js|mjs|cjs|json|ya?ml|toml|dockerfile)$/i.test(file)
      && path.basename(file) !== "Dockerfile"
      && path.basename(file) !== ".env.example") continue;
    const contents = fs.readFileSync(file, "utf8");
    const matches = [...contents.matchAll(forbidden)].map((match) => match[0]);
    if (matches.length) {
      failures.push(`${path.relative(repositoryRoot, file)}: ${[...new Set(matches)].join(", ")}`);
    }
  }
}

const packageJson = JSON.parse(fs.readFileSync(path.join(nodeRoot, "package.json"), "utf8"));
if (!packageJson.dependencies?.mongoose) failures.push("nodejs/package.json must declare mongoose");

if (failures.length) {
  process.stderr.write(`MongoDB decommission guard failed:\n- ${failures.join("\n- ")}\n`);
  process.exit(1);
}

process.stdout.write("MongoDB decommission guard passed: Prisma/SQLite are absent from active code, tests, dependencies, and deployment manifests.\n");
