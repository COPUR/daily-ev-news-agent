# Scope - sagemaker-dg-8318:0001-0200

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`
- Page window: `0001-0200`
- Theme pair: `security_network` + `deployment_inference`
- Diagram count in band: `10`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit endpoint tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0001): This policy grants permissions that allow full access to Amazon SageMaker geospatial through the Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E2 (p.0029): "Resource": "arn:aws:sagemaker:*:*:space/*/CanvasManagedSpace-*", Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E3 (p.0058): from the Amazon SageMaker AI portfolio. The policy is intended to be attached to an IAM role that Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E4 (p.0086): publicly available notebook or source code library, it could access your data. You can restrict which Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E5 (p.0115): allow access through the SageMaker AI console. The second interface endpoint could allow access Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E6 (p.0143): private Amazon VPC and conﬁgure it so that your jobs aren't accessible over the public internet. Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E7 (p.0172): want to remain constant in all training jobs that the hyperparameter tuning job launches. Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.
- E8 (p.0200): For processing jobs, the value is the GPU utilization of the processing Source: `aws-sgmkr-ml/output/sagemaker-dg-8318/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Scope is limited to page window `0001-0200` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-8318/images/page-0091-img-01.png` (referenced on p.0091).
- `aws-sgmkr-ml/output/sagemaker-dg-8318/images/page-0092-img-01.png` (referenced on p.0092).
