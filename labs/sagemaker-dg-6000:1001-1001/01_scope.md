# Scope - sagemaker-dg-6000:1001-1001

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`
- Page window: `1001-1001`
- Theme pair: `deployment_inference` + `monitoring_reliability`
- Diagram count in band: `0`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit model monitor tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.1001): A user is deﬁned as a system-generated actor that runs in a loop and invokes Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E2 (p.1001): requests to an endpoint as part of Inference Recommender. For a typical XGBoost Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E3 (p.1001): container running on an ml.c5.large instance, endpoints can reach 30,000 Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E4 (p.1001): invocations per minute (500 tps) with just 15-20 users. Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E5 (p.1001): • For ResourceLimit, specify MaxNumberOfTests (the maximum number of Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E6 (p.1001): benchmarking load tests for an Inference Recommender job, with a minimum of 1 Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E7 (p.1001): and a maximum of 10) and MaxParallelOfTests (the maximum number of parallel Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.
- E8 (p.1001): benchmarking load tests for an Inference Recommender job, with a minimum of 1 and a Source: `aws-sgmkr-ml/output/sagemaker-dg-6000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `drift detection`, `alerting policy`, `retraining orchestration`.
- Scope is limited to page window `1001-1001` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.1001 and p.1001.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-6000/images/`, map them to this segment with page citations.
