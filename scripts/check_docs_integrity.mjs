import fs from "node:fs";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const excludedSegments = new Set([".git", "node_modules", "dist", ".runtime", "migration-backups"]);
const failures = [];

function filesAt(target, predicate) {
  if (!fs.existsSync(target)) return [];
  const stat = fs.statSync(target);
  if (stat.isFile()) return predicate(target) ? [target] : [];
  return fs.readdirSync(target, { withFileTypes: true }).flatMap((entry) => {
    if (excludedSegments.has(entry.name)) return [];
    return filesAt(path.join(target, entry.name), predicate);
  });
}

const markdownFiles = filesAt(repositoryRoot, (file) => file.endsWith(".md"));
const diagramRoots = [
  path.join(repositoryRoot, "nodejs", "docs", "diagrams"),
  path.join(repositoryRoot, "docs", "aws-serverless", "diagrams"),
];
const plantUmlFiles = diagramRoots.flatMap((diagramRoot) =>
  filesAt(diagramRoot, (file) => file.endsWith(".puml")),
);

for (const file of markdownFiles) {
  const contents = fs.readFileSync(file, "utf8");
  const relativeFile = path.relative(repositoryRoot, file);
  const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of contents.matchAll(linkPattern)) {
    let target = match[1].trim().replace(/^<|>$/g, "");
    if (!target || /^(?:https?:|mailto:|#)/i.test(target)) continue;
    target = target.split(/\s+["']/)[0].split("#")[0];
    if (!target || target.includes("<") || target.includes("$REPO_ROOT")) continue;
    try {
      target = decodeURIComponent(target);
    } catch {
      failures.push(`${relativeFile}: invalid encoded link ${match[1]}`);
      continue;
    }
    const resolved = path.resolve(path.dirname(file), target);
    if (!resolved.startsWith(repositoryRoot + path.sep) || !fs.existsSync(resolved)) {
      failures.push(`${relativeFile}: broken local link ${match[1]}`);
    }
  }

  const staleStorageInstruction = /npm run prisma(?::\w+)?|prisma (?:generate|push)|\/app\/prisma|\.runtime\/(?:newsletter_documents|dedup_engine|cpo_pricing_engine|eventing_engine)\.json|src\/[^\s`]*prisma(?:Adapter|Gateway)\.ts/gi;
  const staleMatches = [...contents.matchAll(staleStorageInstruction)].map((item) => item[0]);
  if (staleMatches.length) {
    failures.push(`${relativeFile}: stale active storage instruction(s): ${[...new Set(staleMatches)].join(", ")}`);
  }

  for (const match of contents.matchAll(/\$REPO_ROOT\/([A-Za-z0-9_./-]+)/g)) {
    const referenced = match[1].replace(/[.,;:]+$/, "");
    if (!referenced || referenced.includes("..")) continue;
    if (!fs.existsSync(path.join(repositoryRoot, referenced))) {
      failures.push(`${relativeFile}: missing $REPO_ROOT path ${referenced}`);
    }
  }
}

const expectedRenders = new Set();
for (const file of plantUmlFiles) {
  const contents = fs.readFileSync(file, "utf8");
  const relativeFile = path.relative(repositoryRoot, file);
  const start = contents.match(/^@startuml\s+([A-Za-z0-9_-]+)\s*$/m);
  if (!start) {
    failures.push(`${relativeFile}: use a named @startuml block for deterministic render parity`);
    continue;
  }
  const render = path.join(path.dirname(file), "rendered", `${start[1]}.svg`);
  expectedRenders.add(path.resolve(render));
  if (!fs.existsSync(render)) {
    failures.push(`${relativeFile}: missing render ${path.relative(repositoryRoot, render)}`);
    continue;
  }
  const svg = fs.readFileSync(render, "utf8");
  if (!svg.includes("<svg") || !svg.includes("<?plantuml ")) {
    failures.push(`${path.relative(repositoryRoot, render)}: not a PlantUML SVG render`);
  }
  if (/database\s+"[^"]*(?:SQLite|Prisma)|newsletter_documents\.json|eventing_engine\.json/i.test(contents)) {
    failures.push(`${relativeFile}: contains retired persistence architecture`);
  }
}

for (const diagramRoot of diagramRoots) {
  for (const render of filesAt(path.join(diagramRoot, "rendered"), (file) => file.endsWith(".svg"))) {
    if (!expectedRenders.has(path.resolve(render))) {
      failures.push(`${path.relative(repositoryRoot, render)}: stale render has no canonical PlantUML source`);
    }
  }
}

const apiCataloguePath = path.join(repositoryRoot, "nodejs", "docs", "API_CATALOGUE.md");
const apiCatalogue = fs.readFileSync(apiCataloguePath, "utf8");
const routeRoot = path.join(repositoryRoot, "nodejs", "src", "routes");
const prefixByFile = new Map([
  ["cpoPricingEngine.ts", "/cpo-pricing-engine"],
  ["dedupEngine.ts", "/dedup-engine"],
  ["epdkStations.ts", "/epdk"],
]);
for (const file of filesAt(routeRoot, (candidate) => candidate.endsWith(".ts"))) {
  const contents = fs.readFileSync(file, "utf8");
  const prefix = prefixByFile.get(path.basename(file)) ?? "";
  const routePattern = /router\.(get|post|put|patch|delete)\(\s*["`]([^"`]+)["`]/g;
  for (const match of contents.matchAll(routePattern)) {
    const method = match[1].toUpperCase();
    const route = `${prefix}${match[2]}`;
    const catalogueRow = `| \`${method}\` | \`${route}\``;
    if (!apiCatalogue.includes(catalogueRow)) {
      failures.push(`nodejs/docs/API_CATALOGUE.md: missing ${method} ${route} from ${path.basename(file)}`);
    }
  }
}

if (failures.length) {
  process.stderr.write(`Documentation integrity check failed:\n- ${failures.join("\n- ")}\n`);
  process.exit(1);
}

process.stdout.write(
  `Documentation integrity check passed: ${markdownFiles.length} active Markdown files, ${plantUmlFiles.length} PlantUML sources, ${expectedRenders.size} SVG renders, and complete route inventory.\n`,
);
