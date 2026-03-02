# Validation - sagemaker-dg-5000:0401-0600

## Acceptance Tests (Measurable)
| Test ID | Test | Threshold | Measurement Method | Page Evidence |
|---|---|---|---|---|
| T1 | Validate `training baselines` | Metric variance <= 1% across fixed-seed reruns | Automated check suite for `training baselines` with weekly report | p.0401 |
| T2 | Validate `tuning strategy` | >= 5% objective improvement over baseline | Automated check suite for `tuning strategy` with weekly report | p.0429 |
| T3 | Validate `failure detection` | Critical training faults detected in <= 5 minutes | Automated check suite for `failure detection` with weekly report | p.0458 |
| T4 | Validate `iam least privilege` | 0 wildcard `Action` in production roles | Automated check suite for `iam least privilege` with weekly report | p.0486 |
| T5 | End-to-end audit traceability | 100% production changes mapped to approver, artifact, and rollback record | Monthly sampled audit with zero critical findings | p.0515 |

## Failure-Mode Analysis and Mitigations
- Risk 1: Control degradation in `training baselines` can permit unsafe behavior. Mitigation: add pre-deploy policy checks, fail-closed enforcement, and weekly exception review (p.0543).
- Risk 2: Drift in `tuning strategy` can break governance or service quality. Mitigation: enable continuous drift detection with automatic quarantine and owner paging (p.0572).
- Risk 3: Weakness in `failure detection` can prolong incidents. Mitigation: run scheduled rollback/recovery drills with explicit RTO/RPO targets and postmortem tracking (p.0600).

## Completion Checks
- [x] `labs/sagemaker-dg-5000:0401-0600/01_scope.md` exists.
- [x] `labs/sagemaker-dg-5000:0401-0600/02_solution.md` exists.
- [x] `labs/sagemaker-dg-5000:0401-0600/03_validation.md` exists.
- [x] Scope includes at least 8 page-cited evidence points.
- [x] Validation includes at least 5 measurable acceptance tests.

## Final Review Gate
Status: **PASS**. Solution, risk controls, and validation tests are internally consistent and traceable to `aws-sgmkr-ml/output/sagemaker-dg-5000/document.md` within `0401-0600`.
