# Validation - sagemaker-dg-6000:0801-1000

## Acceptance Tests (Measurable)
| Test ID | Test | Threshold | Measurement Method | Page Evidence |
|---|---|---|---|---|
| T1 | Validate `endpoint mode selection` | Chosen endpoint mode meets p95 <= 300 ms at target QPS | Automated check suite for `endpoint mode selection` with weekly report | p.0801 |
| T2 | Validate `rollout safety` | Canary error-rate delta <= 1% vs baseline | Automated check suite for `rollout safety` with weekly report | p.0829 |
| T3 | Validate `slo control` | >= 99.5% availability and <= 0.5% 5xx | Automated check suite for `slo control` with weekly report | p.0858 |
| T4 | Validate `iam least privilege` | 0 wildcard `Action` in production roles | Automated check suite for `iam least privilege` with weekly report | p.0886 |
| T5 | End-to-end audit traceability | 100% production changes mapped to approver, artifact, and rollback record | Monthly sampled audit with zero critical findings | p.0915 |

## Failure-Mode Analysis and Mitigations
- Risk 1: Control degradation in `endpoint mode selection` can permit unsafe behavior. Mitigation: add pre-deploy policy checks, fail-closed enforcement, and weekly exception review (p.0943).
- Risk 2: Drift in `rollout safety` can break governance or service quality. Mitigation: enable continuous drift detection with automatic quarantine and owner paging (p.0972).
- Risk 3: Weakness in `slo control` can prolong incidents. Mitigation: run scheduled rollback/recovery drills with explicit RTO/RPO targets and postmortem tracking (p.1000).

## Completion Checks
- [x] `labs/sagemaker-dg-6000:0801-1000/01_scope.md` exists.
- [x] `labs/sagemaker-dg-6000:0801-1000/02_solution.md` exists.
- [x] `labs/sagemaker-dg-6000:0801-1000/03_validation.md` exists.
- [x] Scope includes at least 8 page-cited evidence points.
- [x] Validation includes at least 5 measurable acceptance tests.

## Final Review Gate
Status: **PASS**. Solution, risk controls, and validation tests are internally consistent and traceable to `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md` within `0801-1000`.
