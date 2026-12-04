#!/usr/bin/env node

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromNodeWorkspace = createRequire(path.join(root, "nodejs", "package.json"));
const { parseDocument } = requireFromNodeWorkspace("yaml");
const errors = [];
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /@sha256:[a-f0-9]{64}(?:\s|$)/;

function relative(filePath) {
  return path.relative(root, filePath).split(path.sep).join("/");
}

function lineEntries(filePath) {
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).map((text, index) => ({
    file: relative(filePath),
    line: index + 1,
    text,
  }));
}

function parseWorkflow(filePath) {
  const document = parseDocument(fs.readFileSync(filePath, "utf8"), {
    maxAliasCount: 0,
    prettyErrors: true,
    uniqueKeys: true,
  });
  for (const issue of [...document.errors, ...document.warnings]) {
    errors.push(`${relative(filePath)} is not strict YAML 1.2: ${issue.message}`);
  }
  return document.errors.length === 0 ? document.toJS({ maxAliasCount: 0 }) : {};
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function namedStep(job, name) {
  return asArray(job?.steps).find((step) => step?.name === name);
}

function requireUnconditionalStep(job, name) {
  const step = namedStep(job, name);
  if (!step) {
    errors.push(`release-images.yml is missing step: ${name}`);
    return {};
  }
  if (Object.hasOwn(step, "if")) {
    errors.push(`release-images.yml critical step must be unconditional: ${name}`);
  }
  if (Object.hasOwn(step, "continue-on-error")) {
    errors.push(`release-images.yml critical step must not use continue-on-error: ${name}`);
  }
  return step;
}

function hasPermission(job, permission, expected) {
  return job?.permissions?.[permission] === expected;
}

function requireRunControls(step, description, controls) {
  const run = typeof step?.run === "string" ? step.run : "";
  for (const control of controls) {
    const present = typeof control === "string" ? run.includes(control) : control.test(run);
    if (!present) errors.push(`release-images.yml ${description} is missing control: ${control}`);
  }
  return run;
}

const workflowDir = path.join(root, ".github", "workflows");
const workflowFiles = fs.readdirSync(workflowDir)
  .filter((name) => /\.ya?ml$/i.test(name))
  .map((name) => path.join(workflowDir, name));

let externalActionCount = 0;
for (const workflowPath of workflowFiles) {
  const source = fs.readFileSync(workflowPath, "utf8");
  if (/^\s*pull_request_target\s*:/m.test(source)) {
    errors.push(`${relative(workflowPath)} uses the privileged pull_request_target trigger`);
  }
  if (/^\s*permissions\s*:\s*write-all\s*$/m.test(source)) {
    errors.push(`${relative(workflowPath)} grants write-all permissions`);
  }

  for (const entry of lineEntries(workflowPath)) {
    if (/\bdocker\s+(?:run|pull)\b/.test(entry.text)) {
      const imageReferences = entry.text.match(/[A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}/g) || [];
      const admittedReleaseDigest = relative(workflowPath) === ".github/workflows/release-images.yml"
        && (
          (
            entry.text.includes('"${MONGO_IMAGE}"')
            && /^\s{2}MONGO_IMAGE:\s+\S+@sha256:[a-f0-9]{64}\s*$/m.test(source)
          )
          || (
            entry.text.includes("--platform linux/arm64")
            && /if \[\[ ! "\$\{digest\}" =~ \^sha256:\[a-f0-9\]\{64\}\$ \]\]/.test(source)
            && /echo "IMAGE_DIGEST=\$\{digest\}" >> "\$\{GITHUB_ENV\}"/.test(source)
            && /"\$\{IMAGE\}@\$\{IMAGE_DIGEST\}"/.test(source)
          )
        );
      if (imageReferences.length === 0 && !admittedReleaseDigest) {
        errors.push(`${entry.file}:${entry.line} workflow docker run/pull image must be pinned to a sha256 digest`);
      }
    }
    const match = entry.text.match(/^\s*uses:\s*([^\s#]+)(?:\s+#.*)?$/);
    if (!match || match[1].startsWith("./")) continue;
    externalActionCount += 1;
    const separator = match[1].lastIndexOf("@");
    const ref = separator >= 0 ? match[1].slice(separator + 1) : "";
    if (!shaPattern.test(ref)) {
      errors.push(`${entry.file}:${entry.line} external action must be pinned to a full commit SHA`);
    }
  }
}

const releaseWorkflowPath = path.join(workflowDir, "release-images.yml");
const releaseWorkflow = fs.readFileSync(releaseWorkflowPath, "utf8");
const codeqlWorkflowPath = path.join(workflowDir, "codeql.yml");
const secretScanWorkflowPath = path.join(workflowDir, "secret-scan.yml");
const codeqlWorkflow = fs.readFileSync(codeqlWorkflowPath, "utf8");
const secretScanWorkflow = fs.readFileSync(secretScanWorkflowPath, "utf8");
const releaseConfig = parseWorkflow(releaseWorkflowPath);
const codeqlConfig = parseWorkflow(codeqlWorkflowPath);
const secretScanConfig = parseWorkflow(secretScanWorkflowPath);
const gitleaksConfig = fs.readFileSync(path.join(root, ".gitleaks.toml"), "utf8");
const releaseJobs = releaseConfig.jobs || {};
const codeqlJobs = codeqlConfig.jobs || {};
const secretScanJobs = secretScanConfig.jobs || {};

for (const [name, source, config] of [
  ["codeql.yml", codeqlWorkflow, codeqlConfig],
  ["secret-scan.yml", secretScanWorkflow, secretScanConfig],
]) {
  if (!Object.hasOwn(config.on || {}, "workflow_call")) {
    errors.push(`${name} must expose workflow_call for exact-revision release admission`);
  }
  const checkoutSteps = Object.values(config.jobs || {})
    .flatMap((job) => asArray(job?.steps))
    .filter((step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@"));
  if (checkoutSteps.length === 0 || checkoutSteps.some((step) => step?.with?.ref !== "${{ github.sha }}")) {
    errors.push(`${name} checkout must explicitly pin the scan workspace to github.sha`);
  }
}
const codeqlAnalyzeJob = codeqlJobs.analyze || {};
for (const permission of ["actions", "contents"]) {
  if (!hasPermission(codeqlAnalyzeJob, permission, "read")) {
    errors.push(`codeql.yml analyze job must grant ${permission}: read`);
  }
}
if (!hasPermission(codeqlAnalyzeJob, "security-events", "write")) {
  errors.push("codeql.yml analyze job must grant security-events: write");
}
if (codeqlConfig.permissions?.actions !== "read") {
  errors.push("codeql.yml reusable workflow must declare actions: read");
}
for (const codeqlAction of ["github/codeql-action/init@", "github/codeql-action/analyze@"]) {
  if (!asArray(codeqlAnalyzeJob.steps).some((step) => String(step?.uses || "").startsWith(codeqlAction))) {
    errors.push(`codeql.yml analyze job is missing ${codeqlAction}`);
  }
}
const secretScanSteps = Object.values(secretScanJobs).flatMap((job) => asArray(job?.steps));
if (!secretScanSteps.some((step) => String(step?.uses || "").startsWith("gitleaks/gitleaks-action@"))
  || !secretScanSteps.some((step) => String(step?.uses || "").startsWith("actions/checkout@") && step?.with?.["fetch-depth"] === 0)) {
  errors.push("secret-scan.yml must run pinned gitleaks against full checkout history");
}
const prepareJob = releaseJobs.prepare || {};
const buildPlatformsJob = releaseJobs["build-platforms"] || {};
const admitAndPromoteJob = releaseJobs["admit-and-promote"] || {};
if (admitAndPromoteJob.environment?.name !== "production-release") {
  errors.push("release-images.yml admission/promotion job must bind the stable production-release environment");
}
for (const [jobName, job] of Object.entries({
  verify: releaseJobs.verify,
  codeql: releaseJobs.codeql,
  "secret-scan": releaseJobs["secret-scan"],
  prepare: prepareJob,
  "build-platforms": buildPlatformsJob,
  "admit-and-promote": admitAndPromoteJob,
})) {
  if (Object.hasOwn(job || {}, "if")) {
    errors.push(`release-images.yml admission job must be unconditional: ${jobName}`);
  }
}
for (const [jobName, workflow, requiredPermissions] of [
  ["codeql", "codeql.yml", { actions: "read", contents: "read", "security-events": "write" }],
  ["secret-scan", "secret-scan.yml", { contents: "read", "pull-requests": "read" }],
]) {
  const admissionJob = releaseJobs[jobName] || {};
  if (admissionJob.uses !== `./.github/workflows/${workflow}`) {
    errors.push(`release-images.yml must invoke ${workflow} as a local reusable workflow`);
  }
  for (const [permission, access] of Object.entries(requiredPermissions)) {
    if (!hasPermission(admissionJob, permission, access)) {
      errors.push(`release-images.yml ${jobName} caller must grant ${permission}: ${access}`);
    }
  }
  if (!asArray(prepareJob.needs).includes(jobName)) {
    errors.push(`release-images.yml prepare job must depend on ${jobName}`);
  }
}
if (releaseJobs.verify?.uses !== "./.github/workflows/ci.yml") {
  errors.push("release-images.yml must invoke the local reusable CI workflow");
}
if (!asArray(prepareJob.needs).includes("verify")) {
  errors.push("release-images.yml prepare job must depend on the reusable CI admission gate");
}
if (!asArray(buildPlatformsJob.needs).includes("prepare")) {
  errors.push("release-images.yml platform builds must run only after source/admission preparation");
}
for (const dependency of ["prepare", "build-platforms"]) {
  if (!asArray(admitAndPromoteJob.needs).includes(dependency)) {
    errors.push(`release-images.yml final admission must depend on ${dependency}`);
  }
}
if (/nodejs(?:\\{2}|\/)public(?:\\{2}|\/)/.test(gitleaksConfig)) {
  errors.push(".gitleaks.toml must not blanket-allowlist tracked nodejs/public source files");
}
if (/nodejs(?:\\{2}|\/)data(?:\\{2}|\/)/.test(gitleaksConfig)) {
  errors.push(".gitleaks.toml must not blanket-allowlist tracked nodejs/data or CSV source files");
}
if (/git\s+merge-base\s+--is-ancestor/.test(releaseWorkflow)) {
  errors.push("release-images.yml must require the exact protected-branch tip, not any ancestor");
}
if (/(?:value=|:)["']?latest(?:["'\s]|$)/.test(releaseWorkflow)) {
  errors.push("release-images.yml must not publish the mutable latest tag");
}
if (releaseConfig.concurrency?.group !== "release-images-${{ github.repository }}"
  || releaseConfig.concurrency?.["cancel-in-progress"] !== false) {
  errors.push("release-images.yml must serialize all repository releases without cancellation");
}
for (const imageVariable of ["BUILDKIT_IMAGE", "MONGO_IMAGE", "QEMU_IMAGE"]) {
  if (!/@sha256:[a-f0-9]{64}$/.test(String(releaseConfig.env?.[imageVariable] || ""))) {
    errors.push(`release-images.yml ${imageVariable} must use an immutable digest`);
  }
}
if (releaseConfig.env?.TRIVY_VERSION !== "v0.74.0") {
  errors.push("release-images.yml must pin Trivy v0.74.0");
}
if (releaseConfig.env?.COSIGN_VERSION !== "v3.1.3") {
  errors.push("release-images.yml must pin Cosign v3.1.3");
}
if (releaseConfig.env?.SLSA_PREDICATE_TYPE !== "https://slsa.dev/provenance/v1") {
  errors.push("release-images.yml must declare the SLSA provenance v1 predicate type");
}

const sourceGuardStep = requireUnconditionalStep(prepareJob, "Verify release source is the protected branch tip");
requireRunControls(sourceGuardStep, "protected-source check", [
  /GITHUB_SHA[\s\S]*git rev-parse/,
  "/rules/branches/${matched_branch}?per_page=100",
  'has_rule("deletion")',
  'has_rule("non_fast_forward")',
  "required_approving_review_count",
  "dismiss_stale_reviews_on_push",
  "require_last_push_approval",
  "required_status_checks",
  "strict_required_status_checks_policy",
  '.type == "workflows"',
  'echo "release_branch=${matched_branch}" >> "${GITHUB_OUTPUT}"',
]);
if (sourceGuardStep.id !== "source"
  || prepareJob.outputs?.release_branch !== "${{ steps.source.outputs.release_branch }}"
  || admitAndPromoteJob.env?.RELEASE_BRANCH !== "${{ needs.prepare.outputs.release_branch }}") {
  errors.push("release-images.yml must carry the validated branch into the final pre-promotion recheck");
}
const coordinateStep = requireUnconditionalStep(prepareJob, "Resolve immutable release coordinates");
requireRunControls(coordinateStep, "candidate coordinate resolution", [
  "quarantine-do-not-deploy-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}",
]);

const platformMatrix = asArray(buildPlatformsJob.strategy?.matrix?.include);
const matrixCoordinates = platformMatrix
  .map((entry) => `${entry?.id}:${entry?.platform}`)
  .sort();
if (JSON.stringify(matrixCoordinates) !== JSON.stringify(["amd64:linux/amd64", "arm64:linux/arm64"])) {
  errors.push("release-images.yml must build exactly AMD64 and ARM64 once through one matrix job");
}
const buildSteps = asArray(buildPlatformsJob.steps);
const releaseBuildSteps = buildSteps.filter((step) => String(step?.uses || "").startsWith("docker/build-push-action@"));
if (releaseBuildSteps.length !== 1) {
  errors.push("release-images.yml must have one matrixed build-push step");
} else {
  const build = releaseBuildSteps[0];
  if (build?.with?.outputs !== "type=image,name=${{ env.IMAGE }},push-by-digest=true,name-canonical=true,push=true"
    || build?.with?.provenance !== "mode=max"
    || build?.with?.sbom !== true
    || Object.hasOwn(build.with || {}, "tags")) {
    errors.push("release-images.yml platform build must push once by digest with provenance/SBOM and no tag");
  }
}
const digestUpload = namedStep(buildPlatformsJob, "Transfer platform digest to admission job");
if (digestUpload?.with?.["retention-days"] !== 1 || digestUpload?.with?.["if-no-files-found"] !== "error") {
  errors.push("release-images.yml platform digest evidence must fail closed and retain for one day only");
}

if (Object.hasOwn(admitAndPromoteJob.permissions || {}, "attestations")
  || Object.hasOwn(admitAndPromoteJob.permissions || {}, "artifact-metadata")) {
  errors.push("release-images.yml must not depend on GitHub private-repository artifact attestations");
}
for (const [permission, access] of Object.entries({ contents: "read", "id-token": "write", packages: "write" })) {
  if (!hasPermission(admitAndPromoteJob, permission, access)) {
    errors.push(`release-images.yml final admission must grant ${permission}: ${access}`);
  }
}
const manifestStep = requireUnconditionalStep(admitAndPromoteJob, "Assemble the unadmitted multi-architecture candidate");
requireRunControls(manifestStep, "candidate assembly", [
  '--tag "${CANDIDATE_TAG}"',
  '--metadata-file "${RUNNER_TEMP}/candidate-manifest-metadata.json"',
  '"${IMAGE}@${amd64_digest}"',
  '"${IMAGE}@${arm64_digest}"',
  'echo "AMD64_DIGEST=${amd64_digest}" >> "${GITHUB_ENV}"',
  'echo "ARM64_DIGEST=${arm64_digest}" >> "${GITHUB_ENV}"',
  'echo "IMAGE_DIGEST=${digest}" >> "${GITHUB_ENV}"',
]);
const manifestValidationStep = requireUnconditionalStep(admitAndPromoteJob, "Validate the final OCI manifest");
requireRunControls(manifestValidationStep, "OCI index validation", [
  'docker buildx imagetools inspect --raw "${IMAGE}@${IMAGE_DIGEST}"',
  '["amd64", "arm64"]',
]);

const admissionSteps = asArray(admitAndPromoteJob.steps);
const trivySteps = admissionSteps.filter((step) => String(step?.uses || "").startsWith("aquasecurity/trivy-action@"));
const scannedPlatforms = new Set();
if (trivySteps.length !== 2) {
  errors.push("release-images.yml must have exactly two final-digest Trivy scans");
}
for (const scan of trivySteps) {
  if (Object.hasOwn(scan, "if") || Object.hasOwn(scan, "continue-on-error")) {
    errors.push(`release-images.yml Trivy scan must be unconditional and fail closed: ${scan.name || "unnamed"}`);
  }
  scannedPlatforms.add(scan?.env?.TRIVY_PLATFORM);
  if (scan?.with?.version !== "${{ env.TRIVY_VERSION }}"
    || scan?.with?.["scan-type"] !== "image"
    || scan?.with?.["image-ref"] !== "${{ env.IMAGE }}@${{ steps.manifest.outputs.digest }}"
    || scan?.with?.scanners !== "vuln,secret"
    || scan?.with?.["vuln-type"] !== "os,library"
    || scan?.with?.severity !== "HIGH,CRITICAL"
    || scan?.with?.["ignore-unfixed"] !== "false"
    || scan?.with?.["exit-code"] !== "1") {
    errors.push(`release-images.yml Trivy scan is not a fail-closed immutable-digest scan: ${scan.name || "unnamed"}`);
  }
}
if (JSON.stringify([...scannedPlatforms].sort()) !== JSON.stringify(["linux/amd64", "linux/arm64"])) {
  errors.push("release-images.yml Trivy scans must cover AMD64 and ARM64 separately");
}

const armSmokeStep = requireUnconditionalStep(
  admitAndPromoteJob,
  "Start and health-check the final ARM64 application by immutable digest",
);
requireRunControls(armSmokeStep, "ARM64 application smoke", [
  'docker run --detach --name "${app_name}" --network host --platform linux/arm64',
  '"${IMAGE}@${IMAGE_DIGEST}"',
  '"http://127.0.0.1:18080/health"',
  "process.arch",
  "process.getuid() === 0",
  "for _ in $(seq 1 60)",
  '"${MONGO_IMAGE}"',
]);
const installCosignStep = requireUnconditionalStep(admitAndPromoteJob, "Install Cosign");
if (!String(installCosignStep?.uses || "").startsWith("sigstore/cosign-installer@")
  || installCosignStep?.with?.["cosign-release"] !== "${{ env.COSIGN_VERSION }}") {
  errors.push("release-images.yml must install the pinned Cosign version");
}
const provenanceStep = requireUnconditionalStep(
  admitAndPromoteJob,
  "Create registry-attached SLSA v1 provenance with GitHub OIDC",
);
requireRunControls(provenanceStep, "SLSA v1 attestation", [
  "cosign attest --yes",
  "--type slsaprovenance1",
  '--predicate "${RUNNER_TEMP}/release-provenance-predicate.json"',
  'workflowSha: $workflow_sha',
  'ref: $source_ref',
  'repository: env.GITHUB_REPOSITORY',
  '"${IMAGE}@${IMAGE_DIGEST}"',
]);
if (releaseWorkflow.includes("actions/attest-build-provenance@") || releaseWorkflow.includes("gh attestation verify")) {
  errors.push("release-images.yml must use portable Cosign attestations rather than GitHub-plan-gated attestations");
}
const signStep = requireUnconditionalStep(admitAndPromoteJob, "Sign the admitted digest with GitHub OIDC");
requireRunControls(signStep, "keyless signing", ['cosign sign --yes "${IMAGE}@${IMAGE_DIGEST}"']);
const verificationStep = requireUnconditionalStep(
  admitAndPromoteJob,
  "Verify signature and provenance before promotion",
);
requireRunControls(verificationStep, "signature/provenance verification", [
  "cosign verify \\",
  "cosign verify-attestation \\",
  "--type slsaprovenance1",
  '--certificate-identity "${certificate_identity}"',
  '--certificate-github-workflow-repository "${GITHUB_REPOSITORY}"',
  '--certificate-github-workflow-ref "${GITHUB_REF}"',
  '--certificate-github-workflow-sha "${GITHUB_SHA}"',
  '--certificate-github-workflow-trigger "${GITHUB_EVENT_NAME}"',
  "| @base64d",
  '._type == "https://in-toto.io/Statement/v0.1"',
  '.predicateType == $predicate_type',
  '.predicate.buildDefinition.internalParameters.github.runId == $run_id',
  '.predicate.buildDefinition.internalParameters.github.runAttempt == $run_attempt',
  '.predicate.buildDefinition.internalParameters.github.workflowSha == $source_revision',
  'error("multiple attestations matched the exact release invocation")',
  '"${IMAGE}@${IMAGE_DIGEST}"',
]);
const promotionStep = requireUnconditionalStep(admitAndPromoteJob, "Promote admitted digest to release locators");
requireRunControls(promotionStep, "digest promotion and receipt", [
  '"/repos/${GITHUB_REPOSITORY}/git/ref/heads/${RELEASE_BRANCH}"',
  'if [[ "${current_branch_sha}" != "${GITHUB_SHA}" ]]',
  '"/repos/${GITHUB_REPOSITORY}/rules/branches/${RELEASE_BRANCH}?per_page=100"',
  "Protected branch rules changed while release admission was running",
  "declare -A existing_release_locators",
  "Refusing to overwrite immutable release locator",
  'docker buildx imagetools create --tag "${tag}" "${IMAGE}@${IMAGE_DIGEST}"',
  'if [[ "${promoted_digest}" != "${IMAGE_DIGEST}" ]]',
  "schemaVersion: 2",
  "deploymentReference: $deployment_reference",
  '"linux/amd64": $amd64_digest',
  '"linux/arm64": $arm64_digest',
  'policy: "quarantine-do-not-deploy"',
  'immutableIdentityPolicy: "deploy-and-rollback-by-deploymentReference-only"',
  "release-evidence.sha256",
]);
const promotionRun = String(promotionStep?.run || "");
if (promotionRun.indexOf("Refusing to overwrite immutable release locator") < 0
  || promotionRun.indexOf("docker buildx imagetools create --tag \"${tag}\"")
    < promotionRun.indexOf("Refusing to overwrite immutable release locator")) {
  errors.push("release-images.yml must preflight every release locator before the first tag write");
}
const verificationStepIndex = admissionSteps.indexOf(verificationStep);
const promotionStepIndex = admissionSteps.indexOf(promotionStep);
if (verificationStepIndex < 0 || promotionStepIndex <= verificationStepIndex) {
  errors.push("release-images.yml must promote only after signature and provenance verification");
}
const receiptStep = namedStep(admitAndPromoteJob, "Retain promotion receipt");
if (receiptStep?.with?.["retention-days"] !== 90
  || receiptStep?.with?.["if-no-files-found"] !== "error"
  || !String(receiptStep?.with?.path || "").includes("cosign-attestation-verification.json")
  || !String(receiptStep?.with?.path || "").includes("release-evidence.sha256")) {
  errors.push("release-images.yml must retain complete fail-closed promotion evidence for 90 days");
}

const cleanupJob = releaseJobs["cleanup-failed-candidate"] || {};
if (!asArray(cleanupJob.needs).includes("admit-and-promote")
  || cleanupJob.permissions?.packages !== "write"
  || !String(cleanupJob.if || "").includes("result != 'success'")) {
  errors.push("release-images.yml must run candidate cleanup after failed admission");
}
const cleanupStep = namedStep(cleanupJob, "Delete only this run's candidate-only GHCR version");
requireRunControls(cleanupStep, "failed-candidate cleanup", [
  "quarantine-do-not-deploy-",
  "jq -cr --arg candidate",
  'if [[ "${candidate_record}" == "null" ]]',
  "all($tags[]; startswith",
  "Refusing to delete a candidate version that also has a release locator",
  "--method DELETE",
]);
if (String(cleanupStep?.run || "").includes("jq -cer --arg candidate")) {
  errors.push("release-images.yml zero-candidate cleanup must not fail before its explicit null branch");
}

const dockerfiles = [
  path.join(root, "nodejs", "Dockerfile"),
  path.join(root, "nodejs", "Dockerfile.mock-local-llm"),
  path.join(root, "deploy", "docker", "llm-gemma", "Dockerfile"),
];
let baseImageCount = 0;
for (const dockerfile of dockerfiles) {
  for (const entry of lineEntries(dockerfile)) {
    if (!/^\s*FROM\s+/i.test(entry.text)) continue;
    baseImageCount += 1;
    if (!digestPattern.test(entry.text)) {
      errors.push(`${entry.file}:${entry.line} base image must be pinned to a sha256 digest`);
    }
  }
}

const composeFiles = [
  path.join(root, "docker-compose.yml"),
  path.join(root, "docker-compose.mongo-ha.yml"),
  path.join(root, "docker-compose.auth-ui.yml"),
  path.join(root, "docker-compose.cluster.yml"),
  path.join(root, "docker-compose.prod.yml"),
  path.join(root, "nodejs", "docker-compose.yml"),
];
let composeImageCount = 0;
for (const composeFile of composeFiles) {
  for (const entry of lineEntries(composeFile)) {
    const match = entry.text.match(/^\s*image:\s*([^\s#]+)(?:\s+#.*)?$/);
    if (!match) continue;
    const image = match[1];
    composeImageCount += 1;
    const locallyBuilt = image.startsWith("daily-ev-news-");
    const requiredRuntimeImage = image.startsWith("${APP_IMAGE_REPOSITORY:?")
      && image.includes("@sha256:${APP_IMAGE_SHA256:?");
    if (!locallyBuilt && !requiredRuntimeImage && !/@sha256:[a-f0-9]{64}$/.test(image)) {
      errors.push(`${entry.file}:${entry.line} external Compose image must be pinned to a sha256 digest`);
    }
  }
}

const llamaDockerfile = fs.readFileSync(path.join(root, "deploy", "docker", "llm-gemma", "Dockerfile"), "utf8");
const llamaCompose = fs.readFileSync(path.join(root, "docker-compose.cluster.yml"), "utf8");
const nodeDockerfile = fs.readFileSync(path.join(root, "nodejs", "Dockerfile"), "utf8");
const apiDeployment = fs.readFileSync(path.join(root, "deploy", "k8s", "api-deployment.yaml"), "utf8");
const apiService = fs.readFileSync(path.join(root, "deploy", "k8s", "api-service.yaml"), "utf8");
const apiServiceAccount = fs.readFileSync(path.join(root, "deploy", "k8s", "service-account.yaml"), "utf8");
const apiNetworkPolicy = fs.readFileSync(path.join(root, "deploy", "k8s", "network-policy.yaml"), "utf8");
const apiKustomization = fs.readFileSync(path.join(root, "deploy", "k8s", "kustomization.yaml"), "utf8");
const apiNamespace = fs.readFileSync(path.join(root, "deploy", "k8s", "namespace.yaml"), "utf8");
const productionConfigMap = fs.readFileSync(path.join(root, "deploy", "k8s", "configmap.yaml"), "utf8");
const productionConfigEnv = fs.readFileSync(path.join(root, "deploy", "k8s", "config.env"), "utf8");
if (!/^ARG LLAMA_CPP_REF=[a-f0-9]{40}$/m.test(llamaDockerfile)) {
  errors.push("deploy/docker/llm-gemma/Dockerfile must default LLAMA_CPP_REF to a full commit SHA");
}
if (!/LLAMA_CPP_REF:\s*\$\{LLAMA_CPP_REF:-[a-f0-9]{40}\}/.test(llamaCompose)) {
  errors.push("docker-compose.cluster.yml must default LLAMA_CPP_REF to a full commit SHA");
}
if (!/^USER\s+1000:1000\s*$/m.test(nodeDockerfile)) {
  errors.push("nodejs/Dockerfile runtime must use the fixed non-root 1000:1000 identity");
}
if (!/^USER\s+10001:10001\s*$/m.test(llamaDockerfile)) {
  errors.push("llm-gemma runtime must use the fixed non-root 10001:10001 identity");
}
for (const requiredPolicy of [
  "runAsNonRoot: true",
  "readOnlyRootFilesystem: true",
  "allowPrivilegeEscalation: false",
  "type: RuntimeDefault",
  "- ALL",
]) {
  if (!apiDeployment.includes(requiredPolicy)) {
    errors.push(`deploy/k8s/api-deployment.yaml is missing container hardening: ${requiredPolicy}`);
  }
}
if (!/^\s*RUNTIME_CONFIG_WRITABLE:\s*["']false["']\s*$/m.test(productionConfigMap)) {
  errors.push("deploy/k8s/configmap.yaml must keep runtime configuration mutation disabled");
}
if (/mountPath:\s*\/app\/runtime-config/.test(apiDeployment)) {
  errors.push("production API deployment must not mount a writable runtime configuration path");
}
if (!/^\s{2}replicas:\s*1\s*$/m.test(apiDeployment)) {
  errors.push("production API deployment must remain singleton until DPoP/MCP transient state has a shared store");
}
if (!/^\s{2}strategy:\s*\n\s{4}type:\s*Recreate\s*$/m.test(apiDeployment)) {
  errors.push("production API deployment must use Recreate so singleton security state never overlaps during rollout");
}
if (!/^\s*serviceAccountName:\s*daily-ev-news-app\s*$/m.test(apiDeployment)
  || !/^\s*automountServiceAccountToken:\s*false\s*$/m.test(apiDeployment)) {
  errors.push("production API deployment must use its dedicated identity without an automounted Kubernetes token");
}
if (!/^automountServiceAccountToken:\s*false\s*$/m.test(apiServiceAccount)) {
  errors.push("production API ServiceAccount must disable token automount");
}
if (!/^\s*enableServiceLinks:\s*false\s*$/m.test(apiDeployment)) {
  errors.push("production API deployment must disable Kubernetes service-link environment injection");
}
for (const mode of ["enforce", "audit", "warn"]) {
  if (!new RegExp(`pod-security\\.kubernetes\\.io/${mode}: restricted`).test(apiNamespace)) {
    errors.push(`production namespace must set the restricted Pod Security ${mode} policy`);
  }
}
for (const resource of ["service-account.yaml", "network-policy.yaml"]) {
  const escapedResource = resource.replace(".", "\\.");
  if (!new RegExp(`^\\s*- ${escapedResource}\\s*$`, "m").test(apiKustomization)) {
    errors.push(`deploy/k8s/kustomization.yaml must include ${resource}`);
  }
}
for (const requiredNetworkControl of [
  "kind: NetworkPolicy",
  "- Ingress",
  "- Egress",
  'security.daily-ev-news.io/ingress: "true"',
  'security.daily-ev-news.io/metrics: "true"',
  "kubernetes.io/metadata.name: kube-system",
  "cidr: 0.0.0.0/0",
  "- 10.0.0.0/8",
  "- 127.0.0.0/8",
  "port: 443",
  "port: 9090",
]) {
  if (!apiNetworkPolicy.includes(requiredNetworkControl)) {
    errors.push(`production API NetworkPolicy is missing: ${requiredNetworkControl}`);
  }
}
for (const metricsControl of [
  'INTERNAL_METRICS_ENABLED: "true"',
  'INTERNAL_METRICS_HOST: "0.0.0.0"',
  'INTERNAL_METRICS_PORT: "9090"',
]) {
  if (!productionConfigMap.includes(metricsControl)) {
    errors.push(`production ConfigMap is missing isolated metrics control: ${metricsControl}`);
  }
}
for (const scrapeServiceControl of [
  "app.kubernetes.io/name: daily-ev-news-agent",
  "app.kubernetes.io/component: api",
  'observability.daily-ev/scrape: "true"',
  "name: metrics",
  "targetPort: metrics",
]) {
  if (!apiService.includes(scrapeServiceControl)) {
    errors.push(`production API Service is missing scrape control: ${scrapeServiceControl}`);
  }
}
if (!/^\s*LOG_LEVEL:\s*["']info["']\s*$/m.test(productionConfigMap)) {
  errors.push("deploy/k8s/configmap.yaml must default production logging to info");
}
if (!/security\.daily-ev-news\.io\/dashboard-rollout:\s*["']blocked-requires-dpop-feature-parity["']/.test(productionConfigMap)) {
  errors.push("production ConfigMap must keep dashboard rollout explicitly blocked until DPoP feature parity exists");
}
if (!/^configMapGenerator:\s*$/m.test(apiKustomization)
  || !/^secretGenerator:\s*$/m.test(apiKustomization)
  || !/^\s*- config\.env\s*$/m.test(apiKustomization)
  || !/^\s*- secrets\.env\.example\s*$/m.test(apiKustomization)
  || /disableNameSuffixHash:\s*true/.test(apiKustomization)) {
  errors.push("production Kustomize config and secret inputs must use generated content-hashed names");
}

const documentedConfig = new Map();
for (const match of productionConfigMap.matchAll(/^\s{2}([A-Z][A-Z0-9_]*):\s*["'](.*)["']\s*$/gm)) {
  documentedConfig.set(match[1], match[2]);
}
const generatedConfig = new Map();
for (const line of productionConfigEnv.split(/\r?\n/)) {
  if (!line || line.startsWith("#")) continue;
  const separator = line.indexOf("=");
  if (separator > 0) generatedConfig.set(line.slice(0, separator), line.slice(separator + 1));
}
for (const [key, value] of documentedConfig) {
  if (generatedConfig.get(key) !== value) {
    errors.push(`deploy/k8s/config.env drifted from configmap.yaml at ${key}`);
  }
}
for (const key of generatedConfig.keys()) {
  if (!documentedConfig.has(key)) {
    errors.push(`deploy/k8s/config.env contains undocumented key ${key}`);
  }
}
if (!/^\s*SERVE_DASHBOARD_STATIC:\s*["']false["']\s*$/m.test(productionConfigMap)) {
  errors.push("production must not expose the non-DPoP bundled dashboard");
}
for (const internalBoundary of [
  "SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH",
  "CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH",
]) {
  if (!new RegExp(`^\\s*${internalBoundary}:\\s*["']true["']\\s*$`, "m").test(productionConfigMap)) {
    errors.push(`production ConfigMap must keep ${internalBoundary}=true`);
  }
}
if (!/CORS_ALLOWED_ORIGINS_CSV:\s*["']REPLACE_WITH_DEPLOYED_DPOP_SPA_HTTPS_ORIGIN["']/.test(productionConfigMap)) {
  errors.push("production dashboard origin must remain a fail-closed placeholder until a DPoP SPA is deployed");
}

for (const composeRelativePath of ["docker-compose.auth-ui.yml", "nodejs/docker-compose.yml"]) {
  const composeSource = fs.readFileSync(path.join(root, composeRelativePath), "utf8");
  for (const match of composeSource.matchAll(/^\s*-\s*["']?(\d+):(\d+)(?:\/(?:tcp|udp))?["']?\s*$/gm)) {
    errors.push(`${composeRelativePath} publishes ${match[1]}:${match[2]} on every host interface`);
  }
}
const authCompose = fs.readFileSync(path.join(root, "docker-compose.auth-ui.yml"), "utf8");
const productionCompose = fs.readFileSync(path.join(root, "docker-compose.prod.yml"), "utf8");
if (
  /KEYCLOAK_ADMIN(?:_PASSWORD)?:\s*admin\s*$/m.test(authCompose)
  || /POSTGRES_PASSWORD:\s*keycloak\s*$/m.test(authCompose)
) {
  errors.push("docker-compose.auth-ui.yml must not contain default Keycloak/Postgres credentials");
}
if (/^\s*build:\s*$/m.test(productionCompose)) {
  errors.push("docker-compose.prod.yml must deploy the admitted image digest and never rebuild local source");
}
if (/\.\/nodejs\/\.env/.test(productionCompose)) {
  errors.push("docker-compose.prod.yml must not load the local development env file");
}
for (const productionContainerControl of [
  "pull_policy: always",
  "read_only: true",
  "- ALL",
  "no-new-privileges:true",
  "RUNTIME_CONFIG_WRITABLE: \"false\"",
  "SERVE_DASHBOARD_STATIC: \"false\"",
  "INTERNAL_METRICS_ENABLED: \"true\"",
  '"127.0.0.1:19090:9090"',
  "SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH: \"true\"",
  "CATALOG_ADMIN_REQUIRE_INTERNAL_AUTH: \"true\"",
]) {
  if (!productionCompose.includes(productionContainerControl)) {
    errors.push(`docker-compose.prod.yml is missing: ${productionContainerControl}`);
  }
}

for (const deploymentPath of [
  path.join(root, "deploy", "k8s", "api-deployment.yaml"),
  path.join(root, "docker-compose.prod.yml"),
]) {
  for (const entry of lineEntries(deploymentPath)) {
    if (/\bimage:\s*\S+:latest(?:\s|$)/.test(entry.text)) {
      errors.push(`${entry.file}:${entry.line} production image references must not use the mutable latest tag`);
    }
  }
}

if (errors.length > 0) {
  process.stderr.write("Supply-chain guardrail check failed:\n");
  for (const error of errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}

process.stdout.write(`${JSON.stringify({
  workflowFiles: workflowFiles.length,
  externalActionsPinned: externalActionCount,
  baseImagesPinned: baseImageCount,
  composeImagesChecked: composeImageCount,
  releaseCodeqlAdmission: true,
  releaseSecretScanAdmission: true,
  releasePushByDigest: true,
  releaseFinalPlatformScans: trivySteps.length,
  releaseArm64RuntimeSmoke: true,
  releaseDigestSignedAndAttested: true,
  releaseDigestPromotionOnlyAfterVerification: true,
  trackedPublicSourcesSecretScanned: true,
  mutableLlamaRef: false,
  mutableProductionLatestTag: false,
}, null, 2)}\n`);
process.stdout.write("Supply-chain guardrail check passed.\n");
