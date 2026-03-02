# Scope - sagemaker-dg-2000:1001-1001

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`
- Page window: `1001-1001`
- Theme pair: `deployment_inference` + `studio_platform`
- Diagram count in band: `0`

## Lab Brief
Design an inference deployment plan using this range. How will you choose endpoint mode, rollout safely, and enforce latency/SLO targets? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.1001): • MIG utilization - Per GPU partition usage Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E2 (p.1001): • Memory consumption - Per GPU partition Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E3 (p.1001): • Inference latency - Request processing time Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E4 (p.1001): • Throughput - Requests per second Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E5 (p.1001): Set up Amazon CloudWatch alarms for automated monitoring Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E6 (p.1001): Conﬁgure auto-scaling policies based on MIG utilization Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E7 (p.1001): Using HyperPod CLI Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E8 (p.1001): JumpStart Deployment Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.

## Problem Model
- Current-state constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `1001-1001` and all cited controls are traceable to this segment.

## Diagram/Image References
- Available image references in this band: `0` (< 2). Evidence is grounded in text on p.1001 and p.1001.
- If new visuals are added under `aws-sgmkr-ml/output/sagemaker-dg-2000/images/`, map them to this segment with page citations.
