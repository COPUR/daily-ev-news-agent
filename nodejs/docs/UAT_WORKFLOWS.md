# UAT: Documented Use Cases and Workflows

This document consolidates the currently documented use cases/workflows through
WF-24/UC9 and maps them to UAT coverage.

## 1) Documentation Sources Audited

- `README.md`
- `docs/RUNBOOK.md`
- `docs/CI_CD.md`
- `nodejs/README.md`
- `nodejs/docs/ARCHITECTURE_UML.md`
- `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md`
- `nodejs/docs/RUNTIME_OPERATIONS.md`
- `nodejs/docs/INTEGRATION_MAP.md`
- `nodejs/docs/DEPLOYMENT_GUIDE.md`
- `nodejs/docs/CI_CD.md`
- `nodejs/docs/SMOKE_TEST.md`

## 2) Documented Use Cases (from Architecture)

| Use Case ID | Actor | Use Case | Primary Outcome |
|---|---|---|---|
| UC1 | Operator | Manage Sources | Source CRUD persisted in DB |
| UC2 | Operator | Run Pipeline | New run with logs and draft update |
| UC3 | Operator | Observe Health and Logs | Runtime visibility |
| UC4 | Editor | Refine Draft (EN/TR) | New language variant + version |
| UC5 | Editor | Approve Variant | Variant authorized |
| UC6 | Editor | Post to X | Posted + verified metadata |
| UC6A | Editor | Approve and Post One News Item | Guarded rewrite + one `posted_news` ledger row |
| UC7 | Editor | Manual Lifecycle Actions | Manual posted/delete/rollback |
| UC8 | Scheduler | Scheduled Pipeline Execution | Automated daily run |
| UC9 | Verified local operator | Preview, confirm, observe, or retry bounded pipeline ingestion through MCP | Transactional command receipt and attributable ingestion-only execution |

## 3) Documented Workflow Inventory

| Workflow ID | Workflow | Documentation |
|---|---|---|
| WF-01 | Local bootstrap (non-Docker) | `README.md`, `docs/RUNBOOK.md`, `nodejs/README.md`, `nodejs/docs/DEPLOYMENT_GUIDE.md` |
| WF-02 | Local bootstrap (Docker Compose) | `README.md`, `docs/RUNBOOK.md`, `nodejs/README.md`, `nodejs/docs/DEPLOYMENT_GUIDE.md` |
| WF-03 | Cluster bootstrap (app + Gemma LLM) | `README.md`, `docs/RUNBOOK.md` |
| WF-04 | Health verification (`/health`, `/health/verbose`, dashboard) | `docs/RUNBOOK.md`, `nodejs/docs/RUNTIME_OPERATIONS.md` |
| WF-05 | Source management CRUD | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-06 | Source connector preview/test (`/sources/test-scrape`) | `nodejs/README.md` |
| WF-07 | Pipeline run (sync) | `docs/RUNBOOK.md`, `nodejs/docs/ARCHITECTURE_UML.md` |
| WF-08 | Pipeline run (async + run logs/output) | `docs/RUNBOOK.md`, `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-09 | Scheduler-triggered daily pipeline | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/RUNTIME_OPERATIONS.md` |
| WF-10 | Observability and logs (`/system/*`, `/stats`) | `nodejs/docs/RUNTIME_OPERATIONS.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-11 | News/cluster browsing and article status | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-12 | Newsletter read flow (latest/page/document/versions) | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-13 | Newsletter save-draft flow | `nodejs/docs/ARCHITECTURE_UML.md` |
| WF-14 | Newsletter refine flow | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md`, `nodejs/README.md` |
| WF-15 | Newsletter approve/authorize flow | `nodejs/docs/ARCHITECTURE_UML.md` |
| WF-16 | Newsletter post-to-X flow | `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/INTEGRATION_MAP.md` |
| WF-16A | Per-news approve, multimodal rewrite, deduped X post, and ledger flow | `nodejs/README.md`, `nodejs/docs/ARCHITECTURE_UML.md`, `nodejs/docs/API_CATALOGUE.md` |
| WF-17 | Newsletter manual-posted/delete/rollback flow | `nodejs/docs/ARCHITECTURE_UML.md` |
| WF-18 | Runtime config/secrets management | `nodejs/docs/RUNTIME_OPERATIONS.md`, `nodejs/docs/IMPLEMENTATION_DOCUMENTATION.md` |
| WF-19 | Local LLM ad-hoc prompt/session workflow | `nodejs/docs/SMOKE_TEST.md`, API surface in `nodejs/src/routes/api.ts` |
| WF-20 | CI quality + docker-build + compose-smoke | `docs/CI_CD.md`, `nodejs/docs/CI_CD.md` |
| WF-21 | Release image workflow (multi-arch GHCR) | `docs/CI_CD.md`, `nodejs/docs/CI_CD.md` |
| WF-22 | Deployment + backup + rollback | `nodejs/docs/DEPLOYMENT_GUIDE.md` |
| WF-23 | Post-pull smoke checklist | `nodejs/docs/SMOKE_TEST.md` |
| WF-24 | Governed local Pipeline Operations MCP | `docs/PIPELINE_OPERATIONS_MCP.md`, `docs/architecture/ADR-0021-GOVERNED-PIPELINE-OPERATIONS-MCP.md` |

### 3.1 Sequence Diagram Coverage

Step-level PUML sequence diagrams and rendered SVGs for every workflow and architecture use case are maintained in:

- `USE_CASE_SEQUENCE_DIAGRAMS.md`
- `diagrams/sequence-*.puml`
- `diagrams/rendered/Sequence*.svg`

Related workflows share a sequence diagram when they execute within the same participant and transaction boundary. The catalogue maps each workflow ID to its authoritative PUML source and rendered artifact.

## 4) UAT Suite (Automated)

Automated script:
- `nodejs/scripts/runUatWorkflows.mjs`

The primary script covers UAT-001 through UAT-011. WF-24/UC9 uses the separate
deterministic Pipeline Operations MCP suite so its mutation guardrails and durable
command workflow remain explicit.

Run:

```bash
cd $REPO_ROOT/nodejs
npm run test:uat
```

WF-24/UC9:

```bash
cd $REPO_ROOT/nodejs
npm run test:uat:pipeline-operations
```

Optional flags:

```bash
UAT_BASE_URL=http://127.0.0.1:8000 \
UAT_PIPELINE_TIMEOUT_SEC=240 \
UAT_DISABLE_EXISTING_SOURCES=true \
UAT_AUTH_BEARER_TOKEN=... \
UAT_AUTH_USERNAME=internal-admin \
UAT_AUTH_PASSWORD=... \
UAT_LOCAL_LLM_ENDPOINT_URL=http://127.0.0.1:8081/v1/chat/completions \
UAT_LOCAL_LLM_MODEL=local-model \
UAT_LOCAL_LLM_API_KEY=... \
UAT_ALLOW_DRAFT_MUTATION=true \
UAT_ALLOW_CONFIG_MUTATION=false \
UAT_STRICT_DOC_PARITY=false \
npm run test:uat
```

Gitpod + ChatGPT Atlas shortcut:

```bash
cd $REPO_ROOT/nodejs
GITPOD_WORKSPACE_URL=https://<workspace-id>.gitpod.io \
ATLAS_API_KEY=... \
ATLAS_MODEL=gpt-4o-mini \
npm run test:uat:gitpod:atlas
```

Prompt helper for local ChatGPT Atlas (through `/local-llm/prompt`):

```bash
cd $REPO_ROOT/nodejs
npm run atlas:prompt -- --prompt "Run Gitpod UAT and return only shell commands."
```

Notes:
- `test:uat` defaults to `UAT_DISABLE_EXISTING_SOURCES=true` for deterministic local/Gitpod runs.
- `test:uat:gitpod:atlas` auto-targets `/proxy/8000` when a plain Gitpod workspace URL is provided.
- It enables `UAT_DISABLE_EXISTING_SOURCES=true` by default, then restores source state after the run.
- Pass `UAT_AUTH_BEARER_TOKEN` or `UAT_AUTH_USERNAME` + `UAT_AUTH_PASSWORD` when `/system/*` endpoints require internal auth.

Generated report:
- `nodejs/.runtime/uat-workflows-report.json`

### Automated Case Mapping

| UAT Case | Covers Workflows |
|---|---|
| UAT-001 Health and Dashboard | WF-04 |
| UAT-002 Source Management CRUD | WF-05 |
| UAT-003 Pipeline Async Run | WF-08 |
| UAT-004 News and Cluster Browse | WF-11 |
| UAT-005 Observability Endpoints | WF-10 |
| UAT-006 Newsletter Read Workflow | WF-12 |
| UAT-007 Newsletter Save Draft Workflow | WF-13 |
| UAT-008 Runtime Config and Secrets Read | WF-18 |
| UAT-009 Runtime Config Update (No-op) | WF-18 |
| UAT-010 Local LLM Workflow Surface | WF-19 |
| UAT-011 Runbook/API Parity: Recover Route | WF-07 docs parity check |
| UAT-012 Governed Pipeline Operations MCP | WF-24 / UC9 (`npm run test:uat:pipeline-operations`) |

## 5) Manual UAT (Credential/External/Operational)

The following remain manual (or environment-gated) by design:

- WF-01, WF-02, WF-03: startup workflows on target host(s)
- WF-06: source connector preview quality validation
- WF-07: governed pipeline prepare/confirm/accept path (including the
  `POST /pipeline/run` compatibility alias)
- WF-09: scheduler trigger validation at cron boundary
- WF-14: refine quality checks across provider configurations
- WF-15: authorize transition validation with citation constraints
- WF-16: post-to-X validation with real credentials and verify URL
- WF-17: manual-posted/delete/rollback lifecycle checks
- WF-20, WF-21: CI/release workflow execution in GitHub Actions
- WF-22: deployment backup/rollback rehearsal
- WF-23: post-pull smoke checklist execution

## 6) Documentation Parity Note

`POST /pipeline/runs/<run_id>/recover` is implemented in `nodejs/src/routes/pipeline.ts`
as an authenticated, exact-confirmation `retry_failed_sources` command. Source
IDs are derived by the application service from the persisted failed run.
