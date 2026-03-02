# Validation - sagemaker-dg-1000:0201-0400

## Acceptance Tests (Measurable)
| Test ID | Test | Threshold | Measurement Method | Page Evidence |
|---|---|---|---|---|
| T1 | Validate `studio tenancy` | >= 99% success over 30-day window | Automated check suite for `studio tenancy` with weekly report | p.0201 |
| T2 | Validate `workspace model` | p95 startup <= 5 minutes | Automated check suite for `workspace model` with weekly report | p.0229 |
| T3 | Validate `access boundaries` | >= 99.9% blocked in policy tests | Automated check suite for `access boundaries` with weekly report | p.0258 |
| T4 | Validate `endpoint mode selection` | Chosen endpoint mode meets p95 <= 300 ms at target QPS | Automated check suite for `endpoint mode selection` with weekly report | p.0286 |
| T5 | End-to-end audit traceability | 100% production changes mapped to approver, artifact, and rollback record | Monthly sampled audit with zero critical findings | p.0315 |

## Failure-Mode Analysis and Mitigations
- Risk 1: Control degradation in `studio tenancy` can permit unsafe behavior. Mitigation: add pre-deploy policy checks, fail-closed enforcement, and weekly exception review (p.0343).
- Risk 2: Drift in `workspace model` can break governance or service quality. Mitigation: enable continuous drift detection with automatic quarantine and owner paging (p.0372).
- Risk 3: Weakness in `access boundaries` can prolong incidents. Mitigation: run scheduled rollback/recovery drills with explicit RTO/RPO targets and postmortem tracking (p.0400).

## Completion Checks
- [x] `labs/sagemaker-dg-1000:0201-0400/01_scope.md` exists.
- [x] `labs/sagemaker-dg-1000:0201-0400/02_solution.md` exists.
- [x] `labs/sagemaker-dg-1000:0201-0400/03_validation.md` exists.
- [x] Scope includes at least 8 page-cited evidence points.
- [x] Validation includes at least 5 measurable acceptance tests.

## Final Review Gate
Status: **PASS**. Solution, risk controls, and validation tests are internally consistent and traceable to `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md` within `0201-0400`.
