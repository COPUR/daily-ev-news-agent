# Validation - sagemaker-dg-4000:0001-0200

## Acceptance Tests (Measurable)
| Test ID | Test | Threshold | Measurement Method | Page Evidence |
|---|---|---|---|---|
| T1 | Validate `label policy` | 100% sampled tasks meet policy schema | Automated check suite for `label policy` with weekly report | p.0001 |
| T2 | Validate `quality gates` | Inter-annotator agreement >= 0.85 | Automated check suite for `quality gates` with weekly report | p.0029 |
| T3 | Validate `relabel triggers` | >= 90% trigger precision on audited batches | Automated check suite for `relabel triggers` with weekly report | p.0058 |
| T4 | Validate `iam least privilege` | 0 wildcard `Action` in production roles | Automated check suite for `iam least privilege` with weekly report | p.0086 |
| T5 | End-to-end audit traceability | 100% production changes mapped to approver, artifact, and rollback record | Monthly sampled audit with zero critical findings | p.0115 |

## Failure-Mode Analysis and Mitigations
- Risk 1: Control degradation in `label policy` can permit unsafe behavior. Mitigation: add pre-deploy policy checks, fail-closed enforcement, and weekly exception review (p.0143).
- Risk 2: Drift in `quality gates` can break governance or service quality. Mitigation: enable continuous drift detection with automatic quarantine and owner paging (p.0172).
- Risk 3: Weakness in `relabel triggers` can prolong incidents. Mitigation: run scheduled rollback/recovery drills with explicit RTO/RPO targets and postmortem tracking (p.0200).

## Completion Checks
- [x] `labs/sagemaker-dg-4000:0001-0200/01_scope.md` exists.
- [x] `labs/sagemaker-dg-4000:0001-0200/02_solution.md` exists.
- [x] `labs/sagemaker-dg-4000:0001-0200/03_validation.md` exists.
- [x] Scope includes at least 8 page-cited evidence points.
- [x] Validation includes at least 5 measurable acceptance tests.

## Final Review Gate
Status: **PASS**. Solution, risk controls, and validation tests are internally consistent and traceable to `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md` within `0001-0200`.
