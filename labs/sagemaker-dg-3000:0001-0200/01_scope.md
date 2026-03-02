# Scope - sagemaker-dg-3000:0001-0200

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`
- Page window: `0001-0200`
- Theme pair: `distributed_hyperpod` + `studio_platform`
- Diagram count in band: `8`

## Lab Brief
Design a distributed training strategy for this segment. How will you choose parallelism mode, validate scaling efficiency, and harden recovery for cluster failures? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0001): • --accelerator-partition-validation - Validates compatibility between models and MIG Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E2 (p.0029): Since these are speciﬁc SageMaker permissions, you'll need to create a custom policy: Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E3 (p.0058): By default, the addon creates a public load balancer for use with the web UI. You can customize the Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E4 (p.0086): • User access to EKS cluster: Users need EKS Access Entry conﬁgured with appropriate permissions. Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E5 (p.0115): • Both checkpointless training and elastic training require the EKS add-on to be on version 1.2.0 or Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E6 (p.0143): periodically checks for the elastic event signal by calling elastic_event_detected() function. Once Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E7 (p.0172): Grafana built-in alerting system. For information about how to modify these pre-conﬁgured alerts Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.
- E8 (p.0200): The NodePool sets constraints on the nodes that can be created by Karpenter and the pods that Source: `aws-sgmkr-ml/output/sagemaker-dg-3000/document.md`.

## Problem Model
- Current-state constraints: `parallelism strategy`, `scaling efficiency`, `recovery design`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `0001-0200` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-3000/images/page-0004-img-01.png` (referenced on p.0004).
- `aws-sgmkr-ml/output/sagemaker-dg-3000/images/page-0006-img-01.png` (referenced on p.0006).
