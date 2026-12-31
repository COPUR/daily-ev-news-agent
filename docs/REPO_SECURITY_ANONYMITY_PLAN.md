# Repo Security + Anonymity Plan

## Objective
Keep the repository publish-safe and production-safe by default:
- No user-identifying local path literals in tracked files.
- No hardcoded secret literals in code/docs/config.
- CI branch naming and hygiene checks enforce standards before merge.

## Scope
- Source code (`nodejs/`, `ui/`, `scripts/`).
- Documentation and backlog artifacts (`docs/`, `README.md`, `BACKLOG.md`).
- CI/CD workflows (`.github/workflows/*`).

## Enforced controls
1. Branch naming control
- Script: `scripts/check_branch_naming.mjs`
- CI step: `.github/workflows/ci.yml`
- Allowed names:
  - exact: `main`, `master`, `develop`
  - prefixes: `feat/`, `feature/`, `bugfix/`, `hotfix/`, `release/`, `chore/`, `docs/`, `refactor/`, `test/`, `codex/`, `dependabot/`, `deploy/`

2. Repo hygiene control (anonymity + security literals)
- Script: `scripts/check_repo_hygiene.mjs`
- CI step: `.github/workflows/ci.yml`
- Blocks:
  - absolute user-home path literals (macOS/Linux/Windows forms)
  - external email literals (except allowlisted non-sensitive domains)
  - secret-like literals (OpenAI/HF/GitHub tokens, private-key blocks, JWT-like literals)

3. Secret scanning control
- Workflow: `.github/workflows/secret-scan.yml`
- Tool: gitleaks with `.gitleaks.toml`

## Current baseline actions completed
- Replaced hardcoded local absolute paths with `$REPO_ROOT` placeholders in tracked docs/artifacts.
- Added CI checks for branch naming and repo hygiene.
- Added local Make targets:
  - `make verify-branch-naming`
  - `make verify-repo-hygiene`

## Operational checklist
Before opening a PR:
1. `node scripts/check_branch_naming.mjs <your-branch>`
2. `node scripts/check_repo_hygiene.mjs`
3. `cd nodejs && npm run build && npm test`

Before release:
1. CI pipeline green on `main/master`.
2. Secret scan green.
3. Compose smoke green.

## Next hardening tasks
1. Add signed commit/tag verification gate for release branches.
2. Add SBOM generation and dependency vulnerability threshold gate.
3. Add CODEOWNERS approvals for security-sensitive paths:
   - `.github/workflows/`
   - `scripts/*guard*`
   - `nodejs/src/services/internalAuth*`
   - `nodejs/src/security/*`
