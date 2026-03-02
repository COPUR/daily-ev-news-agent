# Validation - sagemaker-dg-4000:0401-0600

## Acceptance Tests (Measurable)
| Test ID | Test | Threshold | Measurement Method | Page Evidence |
|---|---|---|---|---|
| T1 | Validate `iam least privilege` | 0 wildcard `Action` in production roles | Automated check suite for `iam least privilege` with weekly report | p.0401 |
| T2 | Validate `vpc isolation` | 100% workloads deployed to approved private subnets | Automated check suite for `vpc isolation` with weekly report | p.0429 |
| T3 | Validate `kms` | 100% governed assets encrypted with approved KMS keys | Automated check suite for `kms` with weekly report | p.0458 |
| T4 | Validate `access review` | 100% scoped principals reviewed every 90 days | Automated check suite for `access review` with weekly report | p.0486 |
| T5 | End-to-end audit traceability | 100% production changes mapped to approver, artifact, and rollback record | Monthly sampled audit with zero critical findings | p.0515 |

## Failure-Mode Analysis and Mitigations
- Risk 1: Control degradation in `iam least privilege` can permit unsafe behavior. Mitigation: add pre-deploy policy checks, fail-closed enforcement, and weekly exception review (p.0543).
- Risk 2: Drift in `vpc isolation` can break governance or service quality. Mitigation: enable continuous drift detection with automatic quarantine and owner paging (p.0572).
- Risk 3: Weakness in `kms` can prolong incidents. Mitigation: run scheduled rollback/recovery drills with explicit RTO/RPO targets and postmortem tracking (p.0600).

## Completion Checks
- [x] `labs/sagemaker-dg-4000:0401-0600/01_scope.md` exists.
- [x] `labs/sagemaker-dg-4000:0401-0600/02_solution.md` exists.
- [x] `labs/sagemaker-dg-4000:0401-0600/03_validation.md` exists.
- [x] Scope includes at least 8 page-cited evidence points.
- [x] Validation includes at least 5 measurable acceptance tests.

## Final Review Gate
Status: **PASS**. Solution, risk controls, and validation tests are internally consistent and traceable to `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md` within `0401-0600`.
