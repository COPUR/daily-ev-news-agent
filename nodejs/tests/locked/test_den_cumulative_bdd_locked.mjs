import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function locateRepoRoot() {
  const startDirs = [
    path.dirname(fileURLToPath(import.meta.url)),
    process.cwd(),
  ];
  for (const start of startDirs) {
    let cur = path.resolve(start);
    while (true) {
      if (
        fs.existsSync(path.join(cur, "nodejs", "package.json")) &&
        fs.existsSync(path.join(cur, "regression")) &&
        fs.existsSync(path.join(cur, ".github", "workflows"))
      ) {
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
    }
  }
  throw new Error("Unable to locate repository root from locked test");
}

function collectFiles(dir, predicate) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results.sort();
}

function globToRegExp(globPattern) {
  const normalized = globPattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    if (normalized.slice(i, i + 4) === "/**/") {
      regex += "(?:/.*)?/";
      i += 4;
    } else if (normalized.slice(i, i + 3) === "**/") {
      regex += "(?:.*/)?";
      i += 3;
    } else if (normalized.slice(i, i + 2) === "**") {
      regex += ".*";
      i += 2;
    } else if (normalized[i] === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (normalized[i] === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      const ch = normalized[i];
      if (".+^${}()|[]\\".includes(ch)) {
        regex += "\\" + ch;
      } else {
        regex += ch;
      }
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesAnyGlob(relPosixPath, patterns) {
  const clean = relPosixPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pat) => globToRegExp(String(pat)).test(clean));
}

function parseFeatureScenarios(featureFile) {
  const lines = fs.readFileSync(featureFile, "utf8").split(/\r?\n/);
  let featureTags = [];
  let ruleTags = [];
  let pendingTags = [];
  let seenFeature = false;
  let inRule = false;
  const scenarios = [];
  let currentScenario = null;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("@")) {
      const found = trimmed.match(/@[A-Za-z0-9_.:/-]+/g) || [];
      pendingTags.push(...found);
      continue;
    }
    if (trimmed.startsWith("Feature:")) {
      seenFeature = true;
      featureTags = pendingTags;
      pendingTags = [];
      continue;
    }
    if (trimmed.startsWith("Rule:")) {
      inRule = true;
      ruleTags = pendingTags;
      pendingTags = [];
      currentScenario = null;
      continue;
    }
    const scMatch = trimmed.match(/^(Scenario Outline|Scenario Template|Scenario):\s*(.+)$/);
    if (scMatch && seenFeature) {
      const baseTags = [...featureTags, ...(inRule ? ruleTags : []), ...pendingTags];
      pendingTags = [];
      currentScenario = {
        kind: scMatch[1],
        name: scMatch[2].trim(),
        baseTags,
        exampleBlocks: [],
      };
      scenarios.push(currentScenario);
      continue;
    }
    if (trimmed.startsWith("Examples:") && currentScenario) {
      const exTags = pendingTags;
      pendingTags = [];
      currentScenario.exampleBlocks.push({ tags: exTags, rows: 0, headerSeen: false });
      continue;
    }
    if (trimmed.startsWith("|") && currentScenario && currentScenario.exampleBlocks.length > 0) {
      const block = currentScenario.exampleBlocks[currentScenario.exampleBlocks.length - 1];
      if (!block.headerSeen) {
        block.headerSeen = true;
      } else {
        block.rows += 1;
      }
      continue;
    }
    pendingTags = [];
  }

  const executions = [];
  for (const sc of scenarios) {
    if (sc.kind === "Scenario" || sc.exampleBlocks.length === 0) {
      executions.push({
        name: sc.name,
        tags: new Set(sc.baseTags),
      });
    } else {
      for (const block of sc.exampleBlocks) {
        const count = Math.max(1, block.rows);
        for (let idx = 0; idx < count; idx += 1) {
          executions.push({
            name: `${sc.name} [${idx + 1}]`,
            tags: new Set([...sc.baseTags, ...block.tags]),
          });
        }
      }
    }
  }
  return executions;
}

function evaluateTagExpression(expression, tagSet) {
  const trimmed = String(expression || "").trim();
  if (!trimmed) {
    return true;
  }
  const tokens = [];
  let i = 0;
  while (i < trimmed.length) {
    if (/\s/.test(trimmed[i])) {
      i += 1;
      continue;
    }
    if (trimmed[i] === "(" || trimmed[i] === ")") {
      tokens.push(trimmed[i]);
      i += 1;
      continue;
    }
    if (trimmed[i] === "@") {
      let end = i + 1;
      while (end < trimmed.length && !/[\s()]/.test(trimmed[end])) {
        end += 1;
      }
      tokens.push(trimmed.slice(i, end));
      i = end;
      continue;
    }
    let end = i;
    while (end < trimmed.length && !/[\s()]/.test(trimmed[end])) {
      end += 1;
    }
    tokens.push(trimmed.slice(i, end).toLowerCase());
    i = end;
  }

  let pos = 0;
  function parseOr() {
    let left = parseAnd();
    while (pos < tokens.length && tokens[pos] === "or") {
      pos += 1;
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }
  function parseAnd() {
    let left = parseNot();
    while (pos < tokens.length && tokens[pos] === "and") {
      pos += 1;
      const right = parseNot();
      left = left && right;
    }
    return left;
  }
  function parseNot() {
    if (pos < tokens.length && tokens[pos] === "not") {
      pos += 1;
      return !parseNot();
    }
    return parseAtom();
  }
  function parseAtom() {
    if (tokens[pos] === "(") {
      pos += 1;
      const val = parseOr();
      if (tokens[pos] !== ")") {
        throw new Error(`Unclosed parenthesis in tag expression: ${expression}`);
      }
      pos += 1;
      return val;
    }
    const tok = tokens[pos];
    pos += 1;
    if (!tok || !tok.startsWith("@")) {
      throw new Error(`Unexpected token '${tok}' in tag expression: ${expression}`);
    }
    return tagSet.has(tok);
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Trailing tokens in tag expression: ${expression}`);
  }
  return result;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function extractActiveYamlLines(yamlText) {
  return yamlText
    .split(/\r?\n/)
    .filter((ln) => {
      const t = ln.trim();
      return t.length > 0 && !t.startsWith("#");
    })
    .join("\n");
}

async function loadCucumberConfig(configPath) {
  const mod = await import(pathToFileURL(configPath).href);
  return mod.default || mod;
}

const repoRoot = locateRepoRoot();
const nodejsDir = path.join(repoRoot, "nodejs");
const featuresRoot = path.join(nodejsDir, "tests", "features", "den");

test("cumulative Cucumber config includes all DEN feature files (ADM and new feature) and all step files", async () => {
  const allFeatures = collectFiles(featuresRoot, (f) => f.endsWith(".feature"));
  assert.ok(
    allFeatures.length >= 29,
    `Expected at least 29 DEN feature files (28 baseline + 32_den_cumulative_bdd_all_features.feature), found ${allFeatures.length}`,
  );
  const targetFeature = path.join(featuresRoot, "32_den_cumulative_bdd_all_features.feature");
  assert.ok(
    fs.existsSync(targetFeature),
    "Missing required feature file 32_den_cumulative_bdd_all_features.feature",
  );
  assert.ok(
    parseFeatureScenarios(targetFeature).length >= 1,
    "32_den_cumulative_bdd_all_features.feature must define at least one executable scenario",
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(nodejsDir, "package.json"), "utf8"));
  const cumulativeCmd = String(pkg?.scripts?.["test:bdd:cumulative"] || "");
  assert.ok(cumulativeCmd.length > 0, "package.json must define test:bdd:cumulative");

  const configMatch = cumulativeCmd.match(/--config\s+([^\s"']+)/);
  const activeConfigName = configMatch ? configMatch[1] : "cucumber.mjs";
  const configsToVerify = new Set([
    path.join(nodejsDir, activeConfigName),
    path.join(nodejsDir, "cucumber.cumulative.mjs"),
  ]);

  const allStepFiles = collectFiles(
    path.join(nodejsDir, "tests", "acceptance", "steps"),
    (f) => f.endsWith(".ts") || f.endsWith(".mjs") || f.endsWith(".js"),
  );
  assert.ok(allStepFiles.length >= 25, `Expected step definition files, found ${allStepFiles.length}`);

  for (const cfgPath of configsToVerify) {
    assert.ok(fs.existsSync(cfgPath), `Missing Cucumber config ${path.basename(cfgPath)}`);
    const cfg = await loadCucumberConfig(cfgPath);
    const cfgPaths = Array.isArray(cfg.paths) ? cfg.paths : [];
    const cfgImports = Array.isArray(cfg.import) ? cfg.import : [];

    const missingFeatures = [];
    for (const feat of allFeatures) {
      const relToNode = path.relative(nodejsDir, feat).replace(/\\/g, "/");
      if (!matchesAnyGlob(relToNode, cfgPaths)) {
        missingFeatures.push(path.basename(feat));
      }
    }
    assert.deepEqual(
      missingFeatures,
      [],
      `${path.basename(cfgPath)} excludes DEN feature files: ${missingFeatures.join(", ")}`,
    );

    const missingSteps = [];
    for (const stepFile of allStepFiles) {
      const relToNode = path.relative(nodejsDir, stepFile).replace(/\\/g, "/");
      if (!matchesAnyGlob(relToNode, cfgImports)) {
        missingSteps.push(path.basename(stepFile));
      }
    }
    assert.deepEqual(
      missingSteps,
      [],
      `${path.basename(cfgPath)} omits step definition files: ${missingSteps.join(", ")}`,
    );
  }
});

test("test:bdd:cumulative and ci.yml execute every DEN scenario without excluding ADM or gap tags", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(nodejsDir, "package.json"), "utf8"));
  const cumulativeCmd = String(pkg?.scripts?.["test:bdd:cumulative"] || "");
  assert.match(cumulativeCmd, /cucumber/, "test:bdd:cumulative must execute cucumber");
  assert.doesNotMatch(cumulativeCmd, /--dry-run/, "test:bdd:cumulative must not run in --dry-run mode");
  assert.doesNotMatch(
    cumulativeCmd,
    /\bnot\s+\(?@adm|\bnot\s+@gap/i,
    "test:bdd:cumulative must not exclude @adm-* or @gap tags",
  );

  const tagMatch =
    cumulativeCmd.match(/--tags\s+"([^"]+)"/) ||
    cumulativeCmd.match(/--tags\s+'([^']+)'/) ||
    cumulativeCmd.match(/--tags=([^\s]+)/);
  const configMatch = cumulativeCmd.match(/--config\s+([^\s"']+)/);
  const cfgPath = path.join(nodejsDir, configMatch ? configMatch[1] : "cucumber.mjs");
  const cfg = await loadCucumberConfig(cfgPath);
  const effectiveTagExpr = tagMatch ? tagMatch[1] : String(cfg.tags || "");

  assert.doesNotMatch(
    effectiveTagExpr,
    /\bnot\s+\(?@adm|\bnot\s+@gap/i,
    "Cucumber config tags must not exclude @adm-* or @gap tags",
  );

  const allFeatures = collectFiles(featuresRoot, (f) => f.endsWith(".feature"));
  const excludedScenarios = [];
  let totalExecutions = 0;
  for (const feat of allFeatures) {
    const executions = parseFeatureScenarios(feat);
    for (const ex of executions) {
      totalExecutions += 1;
      if (!evaluateTagExpression(effectiveTagExpr, ex.tags)) {
        excludedScenarios.push(`${path.basename(feat)} :: ${ex.name}`);
      }
    }
  }
  assert.ok(totalExecutions >= 65, `Expected at least 65 total scenario executions, found ${totalExecutions}`);
  assert.deepEqual(
    excludedScenarios,
    [],
    `Cumulative tag filter excludes ${excludedScenarios.length} scenarios (first 5): ${excludedScenarios.slice(0, 5).join("; ")}`,
  );

  const ciActive = extractActiveYamlLines(
    fs.readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"),
  );
  assert.match(ciActive, /npm\s+run\s+test:bdd:cumulative/, "ci.yml must run npm run test:bdd:cumulative");
  const scriptsBlob = Object.values(pkg.scripts || {}).join("\n");
  const runsLockedInCi =
    /node\s+--test[^\n]*(?:tests\/locked|test_den_cumulative_bdd_locked\.mjs)/.test(ciActive) ||
    Object.entries(pkg.scripts || {}).some(
      ([name, cmd]) =>
        /node\s+--test[^\n]*(?:tests\/locked|test_den_cumulative_bdd_locked\.mjs)/.test(String(cmd)) &&
        ciActive.includes(`npm run ${name}`),
    );
  assert.ok(
    runsLockedInCi && !scriptsBlob.includes("--test-skip-pattern"),
    "ci.yml must execute test_den_cumulative_bdd_locked.mjs via node --test",
  );
});

test("acceptance support hooks and step definitions do not skip ADM or gap scenarios or register no-op ADM stubs", () => {
  const acceptanceFiles = collectFiles(
    path.join(nodejsDir, "tests", "acceptance"),
    (f) => f.endsWith(".ts") || f.endsWith(".mjs") || f.endsWith(".js"),
  );
  assert.ok(acceptanceFiles.length > 0, "Expected acceptance support and step files");

  for (const file of acceptanceFiles) {
    const clean = stripJsComments(fs.readFileSync(file, "utf8"));
    const base = path.basename(file);
    assert.doesNotMatch(
      clean,
      /FROZEN_SKIP_TAGS/,
      `${base} still defines or references FROZEN_SKIP_TAGS`,
    );
    assert.doesNotMatch(
      clean,
      /return\s+["']skipped["']/,
      `${base} still skips scenarios via return "skipped"`,
    );
    assert.doesNotMatch(
      clean,
      /FROZEN_ADM_PATTERNS/,
      `${base} still registers FROZEN_ADM_PATTERNS no-op stubs`,
    );
    assert.doesNotMatch(
      clean,
      /\b(?:Given|When|Then)\s*\([^)]*,\s*async\s*\(\s*\)\s*=>\s*undefined\s*\)/,
      `${base} still contains no-op async () => undefined step stubs`,
    );
  }
});

test("regression manifests extend beyond MVP-2 to every MVP and record all DEN features and locked test as PASS", () => {
  const regressionDir = path.join(repoRoot, "regression");
  const manifests = fs
    .readdirSync(regressionDir)
    .filter((name) => /^MVP-\d+\.manifest$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/\d+/)[0]);
      const nb = Number(b.match(/\d+/)[0]);
      return na - nb;
    });

  assert.ok(manifests.includes("MVP-2.manifest"), "MVP-2.manifest must be preserved");
  assert.ok(
    manifests.length >= 2,
    `Regression manifests must extend beyond MVP-2.manifest to later MVPs; found only: ${manifests.join(", ")}`,
  );

  const latestManifestName = manifests[manifests.length - 1];
  const latestNum = Number(latestManifestName.match(/\d+/)[0]);
  assert.ok(latestNum >= 3, `Latest manifest must be MVP-3 or higher, found ${latestManifestName}`);

  const activeLines = fs
    .readFileSync(path.join(regressionDir, latestManifestName), "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const body = activeLines.join("\n");

  assert.doesNotMatch(body, /FROZEN_SKIP/, `${latestManifestName} must not contain FROZEN_SKIP entries`);
  assert.doesNotMatch(body, /\|\s*(?:SKIP|FAIL|PENDING)\b/, `${latestManifestName} must not contain SKIP/FAIL/PENDING`);
  assert.doesNotMatch(body, /\bnot\s+@adm/i, `${latestManifestName} metadata must not exclude @adm tags`);

  const allFeatures = collectFiles(featuresRoot, (f) => f.endsWith(".feature"));
  const passLines = activeLines.filter((l) => /\|\s*PASS\s*$/.test(l));
  const missingFromManifest = [];
  for (const feat of allFeatures) {
    const base = path.basename(feat);
    if (!passLines.some((l) => l.includes(base))) {
      missingFromManifest.push(base);
    }
  }
  assert.deepEqual(
    missingFromManifest,
    [],
    `${latestManifestName} is missing PASS entries for feature files: ${missingFromManifest.join(", ")}`,
  );

  const featureScenarioPassLines = passLines.filter((l) => l.includes(".feature"));
  assert.ok(
    featureScenarioPassLines.length >= 66,
    `Expected at least 66 feature scenario PASS entries in ${latestManifestName}, found ${featureScenarioPassLines.length}`,
  );
  assert.ok(
    passLines.some((l) => l.includes("test_den_cumulative_bdd_locked.mjs")),
    `${latestManifestName} must record test_den_cumulative_bdd_locked.mjs with PASS`,
  );
});

test("ci.yml verifies cumulative regression manifest and zero skipped or undefined Cucumber scenarios", () => {
  const ciActive = extractActiveYamlLines(
    fs.readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"),
  );
  const pkg = JSON.parse(fs.readFileSync(path.join(nodejsDir, "package.json"), "utf8"));
  const referencedScriptBodies = Object.entries(pkg.scripts || {})
    .filter(([name]) => ciActive.includes(`npm run ${name}`))
    .map(([, cmd]) => String(cmd))
    .join("\n");

  const combinedCiCommands = `${ciActive}\n${referencedScriptBodies}`;

  const scriptFiles = [
    ...collectFiles(path.join(repoRoot, "scripts"), (f) => /\.(?:mjs|js|py|sh)$/.test(f)),
    ...collectFiles(path.join(nodejsDir, "scripts"), (f) => /\.(?:mjs|js|py|sh)$/.test(f)),
  ];
  const invokedVerifierContent = scriptFiles
    .filter((f) => combinedCiCommands.includes(path.basename(f)))
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n");

  const verificationSurface = `${combinedCiCommands}\n${invokedVerifierContent}`;
  assert.match(
    verificationSurface,
    /MVP-\d+\.manifest|regression\/MVP-/,
    "CI must verify the cumulative regression manifest",
  );
  assert.match(
    verificationSurface,
    /cucumber\.json/,
    "CI verification must inspect cucumber.json execution results",
  );
  assert.match(
    verificationSurface,
    /skipped/,
    "CI verification must assert zero skipped scenarios/steps in cucumber.json",
  );
});
